// Cache header profiles. Each profile knows which response headers a cache layer sends and how to read
// them. Pure functions over a header getter, so the same code runs in the action, the CLI and the
// browser header decoder on the Pages report.

export type Get = (name: string) => string | null;

/** Normalised cache status of one layer. */
export type LayerStatus = 'HIT' | 'STALE' | 'UPDATING' | 'REVALIDATED' | 'MISS' | 'EXPIRED' | 'BYPASS' | 'DYNAMIC' | 'PRIVATE' | 'UNKNOWN';

/** Statuses where the body came out of a shared cache (not from PHP for this request). */
export const SERVED_FROM_CACHE: ReadonlySet<LayerStatus> = new Set(['HIT', 'STALE', 'UPDATING', 'REVALIDATED']);

export interface Layer {
  profile: ProfileId;
  header: string;
  raw: string;
  status: LayerStatus;
}

export type ProfileId = 'cloudflare' | 'nginx' | 'varnish' | 'litespeed' | 'fastly' | 'generic';

interface Profile {
  id: ProfileId;
  label: string;
  headers: string[];
  read(get: Get): Layer | null;
}

const upstreamStatus = (v: string): LayerStatus => {
  const s = v.trim().toUpperCase();
  return (['HIT', 'STALE', 'UPDATING', 'REVALIDATED', 'MISS', 'EXPIRED', 'BYPASS'] as const).find((x) => x === s) ?? 'UNKNOWN';
};

const NGINX_HEADERS = ['x-fastcgi-cache', 'x-nginx-cache', 'x-proxy-cache', 'x-cache-status', 'x-cache-enabled-status', 'x-srcache-fetch-status'];

export const PROFILES: Profile[] = [
  {
    id: 'cloudflare',
    label: 'Cloudflare (cf-cache-status)',
    headers: ['cf-cache-status'],
    read(get) {
      const raw = get('cf-cache-status');
      if (raw === null) return null;
      const s = raw.trim().toUpperCase();
      const status: LayerStatus = s === 'NONE' || s === 'UNKNOWN' ? 'DYNAMIC' : s === 'DYNAMIC' ? 'DYNAMIC' : upstreamStatus(s);
      return { profile: 'cloudflare', header: 'cf-cache-status', raw, status };
    },
  },
  {
    id: 'litespeed',
    label: 'LiteSpeed (x-litespeed-cache)',
    headers: ['x-litespeed-cache'],
    read(get) {
      const raw = get('x-litespeed-cache');
      if (raw === null) return null;
      const parts = raw.toLowerCase().split(',').map((x) => x.trim());
      // "hit,private" is LiteSpeed's per-visitor private cache, not the shared public cache.
      const status: LayerStatus = parts.includes('private') ? 'PRIVATE' : parts[0] === 'hit' ? 'HIT' : parts[0] === 'miss' ? 'MISS' : 'UNKNOWN';
      return { profile: 'litespeed', header: 'x-litespeed-cache', raw, status };
    },
  },
  {
    id: 'nginx',
    label: 'nginx fastcgi_cache / proxy_cache ($upstream_cache_status)',
    headers: NGINX_HEADERS,
    read(get) {
      for (const h of NGINX_HEADERS) {
        const raw = get(h);
        if (raw !== null) return { profile: 'nginx', header: h, raw, status: upstreamStatus(raw) };
      }
      return null;
    },
  },
  {
    id: 'varnish',
    label: 'Varnish (X-Varnish transaction IDs, Age)',
    headers: ['x-varnish'],
    read(get) {
      const raw = get('x-varnish');
      if (raw === null) return null;
      // One XID = fetched from the backend for this request; two XIDs = served from an object an earlier request stored.
      const ids = raw.trim().split(/\s+/).filter((x) => /^\d+$/.test(x));
      return { profile: 'varnish', header: 'x-varnish', raw, status: ids.length >= 2 ? 'HIT' : ids.length === 1 ? 'MISS' : 'UNKNOWN' };
    },
  },
  {
    id: 'fastly',
    label: 'Fastly (X-Served-By, X-Cache)',
    headers: ['x-served-by', 'x-cache'],
    read(get) {
      const servedBy = get('x-served-by');
      const xc = get('x-cache');
      if (servedBy === null || !/cache-/i.test(servedBy) || xc === null) return null;
      // With shielding X-Cache lists one value per POP, shield first: "MISS, HIT". The edge (last) value decides.
      const last = xc.split(',').map((x) => x.trim().toUpperCase()).at(-1) ?? '';
      return { profile: 'fastly', header: 'x-cache', raw: xc, status: last.startsWith('HIT') ? 'HIT' : last.startsWith('MISS') ? 'MISS' : last.startsWith('PASS') ? 'BYPASS' : 'UNKNOWN' };
    },
  },
  {
    id: 'generic',
    label: 'Generic (X-Cache, Age)',
    headers: ['x-cache', 'age'],
    read(get) {
      const xc = get('x-cache');
      if (xc !== null) {
        const s = xc.toUpperCase();
        const status: LayerStatus = /\bHIT\b/.test(s) ? 'HIT' : /\bMISS\b/.test(s) ? 'MISS' : /\b(BYPASS|PASS)\b/.test(s) ? 'BYPASS' : /\bEXPIRED\b/.test(s) ? 'EXPIRED' : 'UNKNOWN';
        return { profile: 'generic', header: 'x-cache', raw: xc, status };
      }
      const age = get('age');
      if (age !== null && /^\d+$/.test(age.trim())) return { profile: 'generic', header: 'age', raw: age, status: Number(age) > 0 ? 'HIT' : 'MISS' };
      return null;
    },
  },
];

export const PROFILE_IDS = PROFILES.map((p) => p.id);

export function parseProfiles(input: string): ProfileId[] {
  const ids = input
    .split(/[\s,]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (!ids.length || (ids.length === 1 && ids[0] === 'auto')) return [...PROFILE_IDS];
  for (const id of ids) if (!PROFILE_IDS.includes(id as ProfileId)) throw new Error(`Unknown cache-profile "${id}". Use auto or any of: ${PROFILE_IDS.join(', ')}.`);
  return ids as ProfileId[];
}

/**
 * Reads every enabled profile. Fastly claims X-Cache before the generic reader does, and the generic
 * Age fallback only counts when no named layer answered (Varnish and CDNs send Age on their own HITs).
 */
export function readLayers(get: Get, enabled: readonly ProfileId[] = PROFILE_IDS): Layer[] {
  const layers: Layer[] = [];
  for (const p of PROFILES) {
    if (!enabled.includes(p.id)) continue;
    if (p.id === 'generic' && layers.some((l) => l.profile === 'fastly')) continue;
    const l = p.read(get);
    if (!l) continue;
    if (p.id === 'generic' && l.header === 'age' && layers.length) continue;
    layers.push(l);
  }
  return layers;
}

/** True when any shared cache layer served this response. */
export const servedFromCache = (layers: Layer[]) => layers.some((l) => SERVED_FROM_CACHE.has(l.status));

/** Headers as a case-insensitive getter, from a raw "Name: value" block (curl -sI output) or a Headers object. */
export function headerGetter(source: string | Headers): Get {
  if (typeof source !== 'string') return (n) => source.get(n);
  const map = new Map<string, string[]>();
  for (const line of source.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+):\s?(.*)$/.exec(line.trim());
    if (!m) continue;
    const k = m[1].toLowerCase();
    map.set(k, [...(map.get(k) ?? []), m[2].trim()]);
  }
  return (n) => {
    const v = map.get(n.toLowerCase());
    if (!v) return null;
    return n.toLowerCase() === 'set-cookie' ? v.join('\n') : v.join(', ');
  };
}

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  severity: Severity;
  text: string;
}

export interface Analysis {
  layers: Layer[];
  cached: boolean;
  findings: Finding[];
}

/** One response on its own: which layers answered, and what is wrong with it if it came from cache. */
export function analyzeResponse(get: Get, enabled: readonly ProfileId[] = PROFILE_IDS): Analysis {
  const layers = readLayers(get, enabled);
  const cached = servedFromCache(layers);
  const findings: Finding[] = [];
  const setCookie = get('set-cookie');
  const cc = (get('cache-control') ?? '').toLowerCase();
  const vary = (get('vary') ?? '').toLowerCase().split(',').map((x) => x.trim());
  if (!layers.length) findings.push({ id: 'no-cache-header', severity: 'info', text: 'No known cache status header. Add one (for example add_header X-FastCGI-Cache $upstream_cache_status) or set hit rules.' });
  if (cached && setCookie)
    findings.push({ id: 'set-cookie-on-hit', severity: 'critical', text: 'Served from cache WITH Set-Cookie: every visitor who gets this object receives the same cookie (shared session).' });
  if (cached && /\b(private|no-store)\b/.test(cc))
    findings.push({ id: 'private-but-cached', severity: 'high', text: `Origin said "${cc}" but a shared cache served it: the cache ignores Cache-Control (fastcgi_ignore_headers or an override rule).` });
  if (vary.includes('*')) findings.push({ id: 'vary-star', severity: 'medium', text: 'Vary: * makes the response uncacheable for most caches.' });
  if (vary.includes('cookie'))
    findings.push({ id: 'vary-cookie', severity: 'low', text: 'Vary: Cookie splits the cache per cookie string. Cloudflare ignores it for HTML, so it is not a safe way to separate shoppers.' });
  if (!cached && !setCookie && /\bpublic\b|s-maxage|max-age=[1-9]/.test(cc) && layers.length)
    findings.push({ id: 'cacheable-not-cached', severity: 'info', text: 'Response is marked cacheable but no layer served it from cache (first request, or a bypass rule matched).' });
  return { layers, cached, findings };
}
