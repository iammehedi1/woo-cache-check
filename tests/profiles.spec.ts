import { test, expect } from '@playwright/test';
import { analyzeResponse, headerGetter, parseProfiles, readLayers, servedFromCache } from '../src/profiles.ts';
import { parseRules } from '../src/check.ts';

const layers = (raw: string, enabled?: Parameters<typeof readLayers>[1]) => readLayers(headerGetter(raw), enabled);
const status = (raw: string) => layers(raw).map((l) => `${l.profile}:${l.status}`);

test.describe('cache header profiles', () => {
  test('Cloudflare statuses', () => {
    expect(status('cf-cache-status: HIT')).toEqual(['cloudflare:HIT']);
    expect(status('CF-Cache-Status: DYNAMIC')).toEqual(['cloudflare:DYNAMIC']);
    expect(status('cf-cache-status: BYPASS')).toEqual(['cloudflare:BYPASS']);
    expect(status('cf-cache-status: EXPIRED')).toEqual(['cloudflare:EXPIRED']);
    expect(servedFromCache(layers('cf-cache-status: REVALIDATED'))).toBe(true);
    expect(servedFromCache(layers('cf-cache-status: UPDATING'))).toBe(true);
  });

  test('nginx $upstream_cache_status under the usual header names; STALE counts as served from cache', () => {
    for (const h of ['X-FastCGI-Cache', 'X-Nginx-Cache', 'X-Proxy-Cache', 'X-Cache-Status']) expect(status(`${h}: HIT`)).toEqual(['nginx:HIT']);
    expect(servedFromCache(layers('x-fastcgi-cache: STALE'))).toBe(true);
    expect(servedFromCache(layers('x-fastcgi-cache: BYPASS'))).toBe(false);
    expect(servedFromCache(layers('x-fastcgi-cache: EXPIRED'))).toBe(false);
  });

  test('LiteSpeed private cache is per visitor, not a shared HIT', () => {
    expect(status('x-litespeed-cache: hit')).toEqual(['litespeed:HIT']);
    expect(status('x-litespeed-cache: hit,private')).toEqual(['litespeed:PRIVATE']);
    expect(servedFromCache(layers('x-litespeed-cache: hit,private'))).toBe(false);
    expect(status('x-litespeed-cache: miss')).toEqual(['litespeed:MISS']);
  });

  test('Varnish: two transaction IDs mean the object came from cache; Age alone is not used beside it', () => {
    expect(status('X-Varnish: 32770 3\nAge: 41')).toEqual(['varnish:HIT']);
    expect(status('X-Varnish: 32770\nAge: 0')).toEqual(['varnish:MISS']);
  });

  test('Fastly: the edge (last) X-Cache value decides under shielding', () => {
    expect(status('X-Served-By: cache-iad-1, cache-lhr-2\nX-Cache: MISS, HIT')).toEqual(['fastly:HIT']);
    expect(status('X-Served-By: cache-lhr-2\nX-Cache: HIT, MISS')).toEqual(['fastly:MISS']);
    expect(status('X-Served-By: cache-lhr-2\nX-Cache: PASS')).toEqual(['fastly:BYPASS']);
  });

  test('generic X-Cache and Age fallback', () => {
    expect(status('X-Cache: Hit from cloudfront')).toEqual(['generic:HIT']);
    expect(status('X-Cache: Miss from cloudfront')).toEqual(['generic:MISS']);
    expect(status('Age: 120')).toEqual(['generic:HIT']);
    expect(status('Age: 0')).toEqual(['generic:MISS']);
    expect(status('content-type: text/html')).toEqual([]);
  });

  test('stacked layers: Cloudflare in front of nginx; any shared HIT means served from cache', () => {
    const l = layers('cf-cache-status: DYNAMIC\nx-fastcgi-cache: HIT');
    expect(l.map((x) => x.profile)).toEqual(['cloudflare', 'nginx']);
    expect(servedFromCache(l)).toBe(true);
  });

  test('cache-profile restricts which layers are read', () => {
    expect(layers('cf-cache-status: HIT\nx-fastcgi-cache: MISS', ['nginx']).map((x) => x.status)).toEqual(['MISS']);
    expect(parseProfiles('auto')).toHaveLength(6);
    expect(parseProfiles('nginx, cloudflare')).toEqual(['nginx', 'cloudflare']);
    expect(() => parseProfiles('nginx,akamai')).toThrow(/akamai/);
  });
});

test.describe('single response analysis (also used by the browser header decoder)', () => {
  test('Set-Cookie on a cached response is critical', () => {
    const a = analyzeResponse(headerGetter('HTTP/2 200\nx-fastcgi-cache: HIT\nset-cookie: wp_woocommerce_session_x=abc; path=/'));
    expect(a.cached).toBe(true);
    expect(a.findings.map((f) => `${f.id}:${f.severity}`)).toContain('set-cookie-on-hit:critical');
  });

  test('origin said private, cache served it anyway', () => {
    const a = analyzeResponse(headerGetter('cache-control: no-store, private\ncf-cache-status: HIT'));
    expect(a.findings.map((f) => f.id)).toContain('private-but-cached');
  });

  test('Vary: Cookie and Vary: * are reported; no cache header is an info finding', () => {
    expect(analyzeResponse(headerGetter('vary: Accept-Encoding, Cookie\nx-cache: HIT')).findings.map((f) => f.id)).toContain('vary-cookie');
    expect(analyzeResponse(headerGetter('vary: *')).findings.map((f) => f.id)).toEqual(['no-cache-header', 'vary-star']);
  });

  test('headerGetter: curl -sI output, CRLF, repeated headers, status line ignored', () => {
    const g = headerGetter('HTTP/2 200\r\nSet-Cookie: a=1\r\nset-cookie: b=2\r\nVary: Accept-Encoding\r\nvary: Cookie\r\n\r\n');
    expect(g('set-cookie')).toBe('a=1\nb=2');
    expect(g('VARY')).toBe('Accept-Encoding, Cookie');
    expect(g('http/2 200')).toBeNull();
  });
});

test.describe('parsers never throw on arbitrary input (seeded fuzz)', () => {
  // Small deterministic PRNG so failures are reproducible.
  let seed = 20261216;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const alphabet = 'abcxyz-_:;, =\r\n\t*HITMISSageAGE0123456789cf-cache-status x-varnish x-cache set-cookie ()[]\\?^$';
  const junk = (n: number) => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');

  test('headerGetter + analyzeResponse over 2000 random header blocks', () => {
    for (let i = 0; i < 2000; i++) {
      const raw = junk(Math.floor(rnd() * 200));
      const a = analyzeResponse(headerGetter(raw));
      expect(typeof a.cached).toBe('boolean');
      for (const l of a.layers) expect(['HIT', 'STALE', 'UPDATING', 'REVALIDATED', 'MISS', 'EXPIRED', 'BYPASS', 'DYNAMIC', 'PRIVATE', 'UNKNOWN']).toContain(l.status);
    }
  });

  test('parseRules either returns rules or throws a readable Error, never something else', () => {
    for (let i = 0; i < 2000; i++) {
      const raw = junk(Math.floor(rnd() * 60));
      try {
        for (const r of parseRules(raw)) expect(r.pattern).toBeInstanceOf(RegExp);
      } catch (e) {
        expect(e).toBeInstanceOf(Error);
      }
    }
  });
});
