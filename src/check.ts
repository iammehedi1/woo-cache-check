// Core checker. HTTP only, no browser: plain requests with one cookie jar per fictional shopper.
import { analyzeResponse, headerGetter, parseProfiles, PROFILES, type ProfileId, type Severity } from './profiles.ts';

export const VERSION = '1.1.0';

export interface Rule {
  header: string;
  pattern: RegExp;
}

export interface Session {
  addToCart: string;
  marker: string;
}

export interface Config {
  baseUrl: string;
  allowedHosts: string[];
  catalogPaths: string[];
  bypassPaths: string[];
  cartPath: string;
  accountPath: string;
  repeat: number;
  /** Explicit hit-rules input. null means: decide from the cache profiles. */
  hitRules: Rule[] | null;
  profiles: ProfileId[];
  sessionA: Session;
  sessionB: Session;
  loginPath: string; // empty string skips the GET login journey
  loginMarker: string;
  loginUsername: string; // set to use the real WooCommerce login form instead of loginPath
  loginPassword: string;
  fragmentsPath: string; // empty string skips
  storeApiPath: string; // empty string skips
  utmCheck: boolean;
  strict: boolean;
  timeoutMs: number;
}

export type Decision = 'HIT' | 'BYPASS';
export type Status = 'pass' | 'fail' | 'warn' | 'skip';

export interface Observation {
  n: number;
  status: number;
  /** HIT = a shared cache served the body. BYPASS = anything else (MISS, BYPASS, EXPIRED, DYNAMIC, no header). */
  decision: Decision;
  /** What the cache layers said, e.g. "x-fastcgi-cache: MISS". */
  cache: string;
  headers: Record<string, string>;
}

export type Journey = 'catalog' | 'bypass' | 'session-separation' | 'logged-in' | 'headers';

export interface CheckResult {
  id: string;
  journey: Journey;
  severity: Severity;
  name: string;
  path: string;
  expected: string;
  actual: string;
  status: Status;
  /** false only for status "fail" (kept from v1.0 for report consumers). */
  pass: boolean;
  detail: string;
  observations: Observation[];
}

export interface Report {
  tool: 'woo-cache-check';
  version: string;
  target: string;
  ok: boolean;
  passed: number;
  failed: number;
  warned: number;
  skipped: number;
  generatedAt: string;
  /** Cache layers seen in responses, e.g. ["nginx (x-fastcgi-cache)"]. */
  layers: string[];
  rules: string[];
  results: CheckResult[];
}

export const DEFAULTS = {
  allowedHosts: '127.0.0.1\nlocalhost',
  catalogPaths: '/\n/shop/\n/product/fictional-mug/',
  bypassPaths: '/cart/\n/checkout/\n/my-account/',
  cartPath: '/cart/',
  accountPath: '/my-account/',
  repeat: '3',
  cacheProfile: 'auto',
  sessionAAddToCart: '/?add-to-cart=101',
  sessionAMarker: 'Fictional Mug',
  sessionBAddToCart: '/?add-to-cart=202',
  sessionBMarker: 'Fictional Tote',
  loginPath: '/?sim-login=fictional-alex',
  loginMarker: 'Hello fictional-alex',
  fragmentsPath: '/?wc-ajax=get_refreshed_fragments',
  storeApiPath: '/wp-json/wc/store/v1/cart',
  timeoutMs: '10000',
};

export class RefusedTargetError extends Error {}

const list = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// One rule per line: "header-name: regex" (regex is case-insensitive). Commas are allowed inside the regex.
export function parseRules(text: string): Rule[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(':');
      if (i < 1) throw new Error(`Invalid hit rule "${line}". Use "header-name: regex".`);
      const header = line.slice(0, i).trim().toLowerCase();
      const source = line.slice(i + 1).trim();
      if (!HEADER_NAME.test(header)) throw new Error(`Invalid hit rule "${line}": "${header}" is not a valid header name.`);
      if (!source) throw new Error(`Invalid hit rule "${line}": the regex is empty.`);
      let pattern: RegExp;
      try {
        pattern = new RegExp(source, 'i');
      } catch (err) {
        throw new Error(`Invalid hit rule "${line}": ${err instanceof Error ? err.message : String(err)}`);
      }
      return { header, pattern };
    });
}

const bool = (s: string, name: string) => {
  const x = s.trim().toLowerCase();
  if (['true', 'yes', '1', 'on'].includes(x)) return true;
  if (['false', 'no', '0', 'off'].includes(x)) return false;
  throw new Error(`Input "${name}" must be true or false.`);
};

export function buildConfig(get: (name: string) => string | undefined): Config {
  const v = (name: string, fallback: string) => {
    const x = get(name)?.trim();
    return x ? x : fallback;
  };
  const off = (name: string, fallback: string) => (v(name, fallback) === 'none' ? '' : v(name, fallback));
  const baseUrl = get('base-url')?.trim();
  if (!baseUrl) throw new Error('Input "base-url" is required.');
  const repeat = Number(v('repeat', DEFAULTS.repeat));
  if (!Number.isInteger(repeat) || repeat < 2 || repeat > 20) throw new Error('Input "repeat" must be an integer from 2 to 20.');
  const timeoutMs = Number(v('timeout-ms', DEFAULTS.timeoutMs));
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error('Input "timeout-ms" must be a number from 100 to 120000.');
  const loginUsername = v('login-username', '');
  const loginPassword = get('login-password') ?? '';
  if (loginUsername && !loginPassword) throw new Error('Input "login-password" is required when "login-username" is set.');
  const rulesText = get('hit-rules')?.trim();
  return {
    baseUrl,
    allowedHosts: list(v('allowed-hosts', DEFAULTS.allowedHosts)).map((h) => h.toLowerCase()),
    catalogPaths: list(v('catalog-paths', DEFAULTS.catalogPaths)),
    bypassPaths: list(v('bypass-paths', DEFAULTS.bypassPaths)),
    cartPath: v('cart-path', DEFAULTS.cartPath),
    accountPath: v('account-path', DEFAULTS.accountPath),
    repeat,
    hitRules: rulesText ? parseRules(rulesText) : null,
    profiles: parseProfiles(v('cache-profile', DEFAULTS.cacheProfile)),
    sessionA: { addToCart: v('session-a-add-to-cart', DEFAULTS.sessionAAddToCart), marker: v('session-a-marker', DEFAULTS.sessionAMarker) },
    sessionB: { addToCart: v('session-b-add-to-cart', DEFAULTS.sessionBAddToCart), marker: v('session-b-marker', DEFAULTS.sessionBMarker) },
    // "none" disables a path-based check (an empty input falls back to the default).
    loginPath: off('login-path', DEFAULTS.loginPath),
    loginMarker: v('login-marker', DEFAULTS.loginMarker),
    loginUsername,
    loginPassword,
    fragmentsPath: off('fragments-path', DEFAULTS.fragmentsPath),
    storeApiPath: off('store-api-path', DEFAULTS.storeApiPath),
    utmCheck: bool(v('utm-check', 'true'), 'utm-check'),
    strict: bool(v('strict', 'false'), 'strict'),
    timeoutMs,
  };
}

export function assertAllowed(url: URL, allowedHosts: string[]): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RefusedTargetError(`Refused target "${url.protocol}" URL: only http and https are allowed.`);
  }
  if (url.username || url.password) {
    throw new RefusedTargetError('Refused target URL with credentials: remove the user name and password from the URL.');
  }
  // URL.hostname keeps IPv6 brackets; compare exact names only, no wildcards or suffix matching.
  const host = url.hostname.toLowerCase();
  if (!allowedHosts.includes(host)) {
    throw new RefusedTargetError(`Refused target host "${host}": it is not in allowed-hosts (${allowedHosts.join(', ')}).`);
  }
}

// Header names whose values never appear in output.
const SENSITIVE = /^(cookie|set-cookie|authorization|proxy-authorization)$|session|token|auth|nonce|csrf|secret|key/i;

export function redactHeaders(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).map(([k, val]) => [k, SENSITIVE.test(k) ? '[redacted]' : val]));
}

export function isHit(headers: Headers, rules: Rule[]): boolean {
  return rules.some((r) => {
    const val = headers.get(r.header);
    return val !== null && r.pattern.test(val.trim());
  });
}

// Cookies that identify a shopper. If two shoppers ever hold the same value for one of these, they share a session.
// Not woocommerce_cart_hash or woocommerce_items_in_cart: those are derived from cart contents and match
// for any two shoppers with the same items (found on real WooCommerce in CI).
const SESSION_COOKIE = /^(wp_woocommerce_session_|wordpress_logged_in_|wordpress_sec_)/i;

interface Jar {
  name: string;
  cookies: Map<string, string>;
}
const jar = (name: string): Jar => ({ name, cookies: new Map() });

interface Logged {
  who: string;
  method: string;
  path: string;
  obs: Observation;
  setCookieNames: string[];
}

const rand = () => Math.random().toString(36).slice(2, 10);
const withQuery = (path: string, q: string) => `${path}${path.includes('?') ? '&' : '?'}${q}`;

export class Checker {
  readonly secrets = new Set<string>();
  readonly log: Logged[] = [];
  private readonly layersSeen = new Map<string, string>();

  constructor(readonly cfg: Config) {
    assertAllowed(new URL(cfg.baseUrl), cfg.allowedHosts);
    if (cfg.loginPassword) this.secrets.add(cfg.loginPassword);
  }

  private remember(setCookies: string[], j?: Jar) {
    for (const sc of setCookies) {
      const parts = sc.split(';');
      const pair = parts[0];
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value) this.secrets.add(value);
      if (!j) continue;
      let maxAge: number | null = null;
      let expiresAt: number | null = null;
      for (const attr of parts.slice(1)) {
        const i = attr.indexOf('=');
        const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
        const attrValue = i === -1 ? '' : attr.slice(i + 1).trim();
        if (key === 'max-age') {
          if (/^-?\d+$/.test(attrValue)) maxAge = Number(attrValue);
        } else if (key === 'expires') {
          const t = Date.parse(attrValue);
          if (Number.isFinite(t)) expiresAt = t;
        }
      }
      // WordPress clears cookies by sending an expired, empty value. RFC 6265 also lets Max-Age
      // (which takes precedence over Expires) or any past Expires date delete a cookie.
      const removed =
        !value ||
        value === 'deleted' ||
        (maxAge !== null ? maxAge <= 0 : expiresAt !== null ? expiresAt <= Date.now() : /expires=thu, 01[- ]jan[- ]1970/i.test(sc));
      if (removed) j.cookies.delete(name);
      else j.cookies.set(name, value);
    }
  }

  /** One HTTP request. Redirects are followed by hand so every hop is checked against the allowlist and logged. */
  async request(method: 'GET' | 'POST', path: string, j?: Jar, form?: URLSearchParams, hops = 0): Promise<{ res: Response; body: string; obs: Observation }> {
    const url = new URL(path, this.cfg.baseUrl);
    assertAllowed(url, this.cfg.allowedHosts);
    const headers: Record<string, string> = { 'user-agent': `woo-cache-check/${VERSION}`, accept: 'text/html,application/json;q=0.9,*/*;q=0.8' };
    if (j && j.cookies.size) headers.cookie = [...j.cookies].map(([k, val]) => `${k}=${val}`).join('; ');
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    const res = await fetch(url, { method, redirect: 'manual', headers, body: form?.toString(), signal: AbortSignal.timeout(this.cfg.timeoutMs) });
    const setCookies = res.headers.getSetCookie();
    this.remember(setCookies, j);
    const obs = this.observe(0, res);
    this.log.push({
      who: j?.name ?? 'anonymous',
      method,
      path: url.pathname + url.search,
      obs,
      setCookieNames: setCookies.map((c) => c.split('=')[0].trim()),
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.arrayBuffer();
      if (hops >= 5) throw new Error(`Too many redirects from ${url.pathname}`);
      return this.request('GET', new URL(loc, url).href, j, undefined, hops + 1);
    }
    return { res, body: await res.text(), obs };
  }

  get(path: string, j?: Jar) {
    return this.request('GET', path, j);
  }

  private observe(n: number, res: Response): Observation {
    const { layers, cached } = analyzeResponse(headerGetter(res.headers), this.cfg.profiles);
    for (const l of layers) this.layersSeen.set(`${l.profile}:${l.header}`, `${l.profile} (${l.header})`);
    const decision: Decision = (this.cfg.hitRules ? isHit(res.headers, this.cfg.hitRules) : cached) ? 'HIT' : 'BYPASS';
    const keep = new Set(['cache-control', 'set-cookie', 'vary', 'age', ...layers.map((l) => l.header), ...(this.cfg.hitRules ?? []).map((r) => r.header)]);
    const headers: Record<string, string> = {};
    res.headers.forEach((val, k) => {
      if (keep.has(k)) headers[k] = val;
    });
    return {
      n,
      status: res.status,
      decision,
      cache: layers.length ? layers.map((l) => `${l.header}: ${l.raw}`).join('; ') : 'no cache header',
      headers: redactHeaders(headers),
    };
  }

  private async repeatGet(path: string, j?: Jar) {
    const obs: Observation[] = [];
    let body = '';
    for (let n = 1; n <= this.cfg.repeat; n++) {
      const r = await this.get(path, j);
      obs.push({ ...r.obs, n });
      body = r.body;
    }
    return { obs, body };
  }

  /** Real WooCommerce login form: read the nonce from a cache-busting URL (so the probe never primes the cache), then POST. */
  private async formLogin(j: Jar): Promise<string | null> {
    const c = this.cfg;
    const page = await this.get(withQuery(c.accountPath, `wcc-login=${rand()}`), j);
    const input = (name: string) => {
      const tag = page.body.match(new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, 'i'))?.[0];
      return tag?.match(/value=["']([^"']*)["']/i)?.[1];
    };
    const nonce = input('woocommerce-login-nonce');
    if (!nonce) return `No WooCommerce login form (woocommerce-login-nonce) on ${c.accountPath}`;
    const form = new URLSearchParams({ username: c.loginUsername, password: c.loginPassword, 'woocommerce-login-nonce': nonce, _wp_http_referer: input('_wp_http_referer') ?? c.accountPath, login: 'Log in' });
    await this.request('POST', c.accountPath, j, form);
    return [...j.cookies.keys()].some((k) => k.startsWith('wordpress_logged_in_')) ? null : 'Login form did not set a wordpress_logged_in_ cookie (wrong credentials, or a security plugin blocked the POST)';
  }

  async run(): Promise<Report> {
    const c = this.cfg;
    const results: CheckResult[] = [];
    const add = (r: Omit<CheckResult, 'actual' | 'pass'> & { actual?: string }) =>
      results.push({ actual: r.observations.at(-1)?.decision ?? '-', ...r, pass: r.status !== 'fail' });
    const hitsOf = (obs: Observation[]) => obs.filter((o) => o.decision === 'HIT');

    // 1. Anonymous catalog: warm-up request(s), then the last request must be a HIT.
    const catalogHits: Observation[] = [];
    for (const path of c.catalogPaths) {
      const { obs } = await this.repeatGet(path);
      const last = obs.at(-1)!;
      const ok200 = obs.every((o) => o.status === 200);
      catalogHits.push(...hitsOf(obs));
      add({
        id: 'catalog-hit',
        journey: 'catalog',
        severity: 'medium',
        name: `Anonymous catalog ${path}`,
        path,
        expected: 'HIT after warm-up',
        status: ok200 && last.decision === 'HIT' ? 'pass' : 'fail',
        detail: !ok200
          ? `Non-200 status: ${obs.map((o) => o.status).join(', ')}`
          : last.decision === 'HIT'
            ? `HIT on request ${obs.findIndex((o) => o.decision === 'HIT') + 1} of ${obs.length} (${last.cache})`
            : `No HIT after ${obs.length} requests (${last.cache}). Every anonymous visitor reaches PHP.`,
        observations: obs,
      });
    }

    // 2. Vary on cached catalog pages.
    if (catalogHits.length) {
      const varies = [...new Set(catalogHits.map((o) => o.headers.vary).filter(Boolean))];
      const star = varies.some((v) => /(^|,)\s*\*/.test(v));
      const cookie = varies.some((v) => /\bcookie\b/i.test(v));
      add({
        id: 'vary',
        journey: 'headers',
        severity: star ? 'medium' : 'low',
        name: 'Vary on cached catalog responses',
        path: c.catalogPaths.join(' '),
        expected: 'no Vary: Cookie or Vary: *',
        actual: varies.join(' | ') || 'none',
        status: star || cookie ? 'warn' : 'pass',
        detail: star
          ? 'Vary: * on a cached page: most caches treat it as uncacheable, browsers revalidate every time.'
          : cookie
            ? 'Vary: Cookie: the cache keeps one copy per cookie string (analytics cookies make that one per visitor), and Cloudflare ignores Vary for HTML, so it does not separate shoppers there.'
            : varies.length
              ? `Vary: ${varies.join(' | ')}`
              : 'No Vary header on cached catalog pages.',
        observations: catalogHits.slice(0, 3),
      });
    }

    // 3. utm_* handling: does a new campaign value reuse the warm cache entry?
    if (c.utmCheck && c.catalogPaths.length) {
      const base = c.catalogPaths[1] ?? c.catalogPaths[0];
      const path = withQuery(base, `utm_source=woo-cache-check&utm_medium=test&utm_campaign=${rand()}`);
      const a = await this.get(path);
      const b = await this.get(path);
      const obs = [{ ...a.obs, n: 1 }, { ...b.obs, n: 2 }];
      const first = a.obs.decision === 'HIT';
      add({
        id: 'utm-cache-key',
        journey: 'catalog',
        severity: 'low',
        name: `utm_* parameters share the cache entry of ${base}`,
        path: `${base}?utm_…`,
        expected: 'HIT on the first request with a new utm_campaign value',
        status: first ? 'pass' : 'warn',
        detail: first
          ? 'utm_* parameters are ignored in the cache key: a never-seen campaign value was a HIT.'
          : b.obs.decision === 'HIT'
            ? 'Each utm_* value is its own cache entry: the first visit from every new campaign link runs PHP, and the cache fills with copies.'
            : 'Requests with utm_* parameters are never cached: all campaign traffic reaches PHP.',
        observations: obs,
      });
    }

    // 4. Session separation: two fictional shoppers each add a different product.
    const jarA = jar('session A');
    const jarB = jar('session B');
    await this.get(c.sessionA.addToCart, jarA);
    await this.get(c.sessionB.addToCart, jarB);
    const pairs = [
      ['A', jarA, c.sessionA.marker, c.sessionB.marker],
      ['B', jarB, c.sessionB.marker, c.sessionA.marker],
    ] as const;
    for (const [label, j, own, other] of pairs) {
      const { obs, body } = await this.repeatGet(c.cartPath, j);
      const sawOwn = body.includes(own);
      const sawOther = body.includes(other);
      const hit = hitsOf(obs).length > 0;
      add({
        id: 'cart-session-separation',
        journey: 'session-separation',
        severity: sawOther ? 'critical' : 'high',
        name: `Session ${label} sees only its own cart`,
        path: c.cartPath,
        expected: `BYPASS, shows "${own}", never "${other}"`,
        status: sawOwn && !sawOther && !hit ? 'pass' : 'fail',
        detail: sawOther
          ? `Session ${label} saw the other shopper's item "${other}": cart pages are shared between visitors`
          : !sawOwn
            ? `Session ${label} did not see its own item "${own}"${hit ? ' (cart served from cache)' : ''}`
            : hit
              ? 'Cart was served from cache'
              : 'Own item only, never cached',
        observations: obs,
      });
    }

    // 5. Cart fragments (wc-ajax) and Store API cart: per-shopper JSON, must never come from a shared cache.
    for (const [id, label, path] of [
      ['cart-fragments-session-separation', 'Cart fragments (wc-ajax)', c.fragmentsPath],
      ['store-api-session-separation', 'Store API cart', c.storeApiPath],
    ] as const) {
      if (!path) continue;
      const a = await this.repeatGet(path, jarA);
      const b = await this.repeatGet(path, jarB);
      const obs = [...a.obs, ...b.obs.map((o) => ({ ...o, n: o.n + a.obs.length }))];
      const missing = [...a.obs, ...b.obs].every((o) => o.status === 404);
      const leakA = b.body.includes(c.sessionA.marker);
      const leakB = a.body.includes(c.sessionB.marker);
      const leak = leakA || leakB;
      const hits = hitsOf(obs);
      add({
        id,
        journey: 'session-separation',
        severity: leak ? 'critical' : 'high',
        name: `${label} never cached or shared`,
        path,
        expected: 'BYPASS for both sessions, no item of the other session',
        actual: missing ? '404' : leak ? 'LEAK' : hits.length ? 'HIT' : 'BYPASS',
        status: missing ? 'skip' : leak || hits.length ? 'fail' : 'pass',
        detail: missing
          ? `${path} returned 404 for both sessions: endpoint not present, check skipped`
          : leakA
            ? `Session B received session A's cart data ("${c.sessionA.marker}") from ${path}`
            : leakB
              ? `Session A received session B's cart data ("${c.sessionB.marker}") from ${path}`
              : hits.length
                ? `HIT on request ${hits.map((o) => o.n).join(', ')} of ${obs.length} (requests 1-${a.obs.length} session A, then session B)`
                : `${obs.length} of ${obs.length} requests bypassed (sessions A and B)`,
        observations: obs,
      });
    }

    // 6. Session cookie replay: a third shopper repeats session A's add-to-cart URL and must get a fresh session.
    {
      const jarC = jar('session C');
      const r = await this.get(c.sessionA.addToCart, jarC);
      const shared = [...jarC.cookies].filter(([k, val]) => SESSION_COOKIE.test(k) && [...jarA.cookies, ...jarB.cookies].some(([k2, v2]) => k2 === k && v2 === val)).map(([k]) => k);
      const issuedToA = [...jarA.cookies.keys()].some((k) => SESSION_COOKIE.test(k));
      add({
        id: 'session-cookie-replay',
        journey: 'session-separation',
        severity: 'critical',
        name: 'A new shopper never receives another shopper\'s session cookie',
        path: c.sessionA.addToCart,
        expected: 'fresh session cookie for session C',
        actual: shared.length ? 'SHARED' : 'separate',
        status: !issuedToA ? 'skip' : shared.length ? 'fail' : 'pass',
        detail: !issuedToA
          ? 'Session A received no WooCommerce session cookie, so there is nothing to compare'
          : shared.length
            ? `Session C was handed session A's ${shared.join(', ')} (value hidden): a cached response replayed Set-Cookie, so both shoppers now share one cart`
            : 'Session C got its own session cookie',
        observations: [{ ...r.obs, n: 1 }],
      });
    }

    // 7. Logged-in journey: account page and catalog must bypass for a logged-in user; anonymous must not see the account.
    if (c.loginUsername || c.loginPath) {
      const jarL = jar('logged-in');
      const loginError = c.loginUsername ? await this.formLogin(jarL) : (await this.get(c.loginPath, jarL), null);
      const acct = await this.repeatGet(c.accountPath, jarL);
      const acctHit = hitsOf(acct.obs).length > 0;
      const shown = acct.body.includes(c.loginMarker);
      add({
        id: 'logged-in-account-bypass',
        journey: 'logged-in',
        severity: 'high',
        name: 'Logged-in account page bypasses cache',
        path: c.accountPath,
        expected: `BYPASS, shows "${c.loginMarker}"`,
        status: !loginError && !acctHit && shown ? 'pass' : 'fail',
        detail: loginError ?? (acctHit ? 'Account page was served from cache to a logged-in user' : shown ? 'Bypassed, logged-in content shown' : `Login marker "${c.loginMarker}" not found`),
        observations: acct.obs,
      });
      const anon = await this.repeatGet(c.accountPath);
      const leak = anon.body.includes(c.loginMarker);
      add({
        id: 'logged-in-content-leak',
        journey: 'logged-in',
        severity: 'critical',
        name: 'Anonymous visitor never sees the logged-in account',
        path: c.accountPath,
        expected: `no "${c.loginMarker}"`,
        actual: leak ? 'LEAK' : 'no leak',
        status: leak ? 'fail' : 'pass',
        detail: leak ? 'Anonymous request received the logged-in account page from cache' : 'Logged-in content not visible to anonymous visitor',
        observations: anon.obs,
      });
      const catPath = c.catalogPaths[0] ?? '/';
      const cat = await this.repeatGet(catPath, jarL);
      const catHit = hitsOf(cat.obs).length > 0;
      add({
        id: 'logged-in-catalog-bypass',
        journey: 'logged-in',
        severity: 'high',
        name: `Logged-in catalog ${catPath} bypasses cache`,
        path: catPath,
        expected: 'BYPASS',
        status: loginError ? 'skip' : catHit ? 'fail' : 'pass',
        detail: loginError ?? (catHit ? 'Logged-in user was served the shared anonymous page (admin bar, account links and nonces are wrong or stale)' : 'Bypassed for logged-in user'),
        observations: cat.obs,
      });
    }

    // 8. Bypass routes, anonymous and with a cart session: never a HIT.
    for (const path of c.bypassPaths) {
      for (const [who, j] of [
        ['anonymous', undefined],
        ['session A', jarA],
      ] as const) {
        const { obs } = await this.repeatGet(path, j);
        const hits = hitsOf(obs);
        add({
          id: 'bypass-route',
          journey: 'bypass',
          severity: 'high',
          name: `${path} bypasses cache (${who})`,
          path,
          expected: 'BYPASS on every request',
          actual: hits.length ? 'HIT' : 'BYPASS',
          status: hits.length ? 'fail' : 'pass',
          detail: hits.length ? `HIT on request ${hits.map((o) => o.n).join(', ')} of ${obs.length} (${hits[0].cache})` : `${obs.length} of ${obs.length} bypassed`,
          observations: obs,
        });
      }
    }

    // 9. Every request of the run: a response served from cache must never carry Set-Cookie.
    {
      const bad = this.log.filter((l) => l.obs.decision === 'HIT' && l.setCookieNames.length);
      const paths = [...new Set(bad.map((l) => l.path))];
      add({
        id: 'set-cookie-on-cached-response',
        journey: 'headers',
        severity: 'critical',
        name: 'No cached response sets a cookie',
        path: paths.join(' ') || `${this.log.length} requests`,
        expected: 'no Set-Cookie on any HIT',
        actual: bad.length ? 'Set-Cookie on HIT' : 'none',
        status: bad.length ? 'fail' : 'pass',
        detail: bad.length
          ? `${bad.length} cached response(s) carried Set-Cookie (${[...new Set(bad.flatMap((l) => l.setCookieNames))].join(', ')}) on ${paths.join(', ')}: the cache stored a session cookie and hands it to every visitor`
          : `Checked all ${this.log.length} responses of this run, including redirects and login`,
        observations: bad.slice(0, 6).map((l, i) => ({ ...l.obs, n: i + 1 })),
      });
    }

    if (c.strict) for (const r of results) if (r.status === 'warn') Object.assign(r, { status: 'fail', pass: false });
    const count = (s: Status) => results.filter((r) => r.status === s).length;
    const failed = count('fail');
    return {
      tool: 'woo-cache-check',
      version: VERSION,
      target: new URL(c.baseUrl).origin,
      ok: failed === 0,
      passed: count('pass'),
      failed,
      warned: count('warn'),
      skipped: count('skip'),
      generatedAt: new Date().toISOString(),
      layers: [...this.layersSeen.values()],
      rules: c.hitRules ? c.hitRules.map((r) => `${r.header}: ${r.pattern.source}`) : PROFILES.filter((p) => c.profiles.includes(p.id)).map((p) => `profile ${p.id}: ${p.label}`),
      results,
    };
  }

  // Final safety net: strip every cookie value (and the login password) this run ever handled from any text we emit.
  scrub(text: string): string {
    let out = text;
    for (const s of [...this.secrets].sort((a, b) => b.length - a.length)) if (s.length >= 4) out = out.split(s).join('[redacted]');
    return out;
  }

  // Scrub the report's free-text values before serialising, so a cookie value that happens to match a
  // status word or a JSON/XML token cannot corrupt the JSON, XML or Markdown structure. Schema fields
  // that are fixed by the checker stay intact; header maps are scrubbed by value, not by header name.
  scrubReport(report: Report): Report {
    const results = report.results.map((r) => ({
      ...r,
      id: r.id,
      journey: r.journey,
      severity: r.severity,
      status: r.status,
      name: this.scrub(r.name),
      path: this.scrub(r.path),
      expected: this.scrub(r.expected),
      actual: this.scrub(r.actual),
      detail: this.scrub(r.detail),
      observations: r.observations.map((o) => ({
        ...o,
        n: o.n,
        status: o.status,
        decision: o.decision,
        cache: this.scrub(o.cache),
        headers: Object.fromEntries(Object.entries(o.headers).map(([k, v]) => [this.scrub(k), this.scrub(v)])),
      })),
    }));
    return {
      ...report,
      tool: report.tool,
      version: report.version,
      target: report.target,
      generatedAt: report.generatedAt,
      layers: report.layers,
      rules: report.rules.map((x) => this.scrub(x)),
      results,
    };
  }
}
