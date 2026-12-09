// Core checker. HTTP only, no browser: every request is a plain GET with its own cookie jar.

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
  hitRules: Rule[];
  sessionA: Session;
  sessionB: Session;
  loginPath: string; // empty string skips the logged-in journey
  loginMarker: string;
  timeoutMs: number;
}

export type Decision = 'HIT' | 'BYPASS';

export interface Observation {
  n: number;
  status: number;
  decision: Decision;
  headers: Record<string, string>;
}

export interface CheckResult {
  journey: 'catalog' | 'bypass' | 'session-separation' | 'logged-in';
  name: string;
  path: string;
  expected: string;
  actual: string;
  pass: boolean;
  detail: string;
  observations: Observation[];
}

export interface Report {
  tool: 'woo-cache-check';
  target: string;
  ok: boolean;
  passed: number;
  failed: number;
  generatedAt: string;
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
  hitRules: 'x-cache: \\bhit\\b\ncf-cache-status: ^hit$\nx-litespeed-cache: ^hit\nx-proxy-cache: ^hit\nage: ^[1-9]\\d*$',
  sessionAAddToCart: '/?add-to-cart=101',
  sessionAMarker: 'Fictional Mug',
  sessionBAddToCart: '/?add-to-cart=202',
  sessionBMarker: 'Fictional Tote',
  loginPath: '/?sim-login=fictional-alex',
  loginMarker: 'Hello fictional-alex',
  timeoutMs: '10000',
};

export class RefusedTargetError extends Error {}

const list = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

// One rule per line: "header-name: regex" (regex is case-insensitive). Commas are allowed inside the regex.
export function parseRules(text: string): Rule[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(':');
      if (i < 1) throw new Error(`Invalid hit rule "${line}". Use "header-name: regex".`);
      return { header: line.slice(0, i).trim().toLowerCase(), pattern: new RegExp(line.slice(i + 1).trim(), 'i') };
    });
}

export function buildConfig(get: (name: string) => string | undefined): Config {
  const v = (name: string, fallback: string) => {
    const x = get(name)?.trim();
    return x ? x : fallback;
  };
  const baseUrl = get('base-url')?.trim();
  if (!baseUrl) throw new Error('Input "base-url" is required.');
  const repeat = Number(v('repeat', DEFAULTS.repeat));
  if (!Number.isInteger(repeat) || repeat < 2 || repeat > 20) throw new Error('Input "repeat" must be an integer from 2 to 20.');
  return {
    baseUrl,
    allowedHosts: list(v('allowed-hosts', DEFAULTS.allowedHosts)).map((h) => h.toLowerCase()),
    catalogPaths: list(v('catalog-paths', DEFAULTS.catalogPaths)),
    bypassPaths: list(v('bypass-paths', DEFAULTS.bypassPaths)),
    cartPath: v('cart-path', DEFAULTS.cartPath),
    accountPath: v('account-path', DEFAULTS.accountPath),
    repeat,
    hitRules: parseRules(v('hit-rules', DEFAULTS.hitRules)),
    sessionA: { addToCart: v('session-a-add-to-cart', DEFAULTS.sessionAAddToCart), marker: v('session-a-marker', DEFAULTS.sessionAMarker) },
    sessionB: { addToCart: v('session-b-add-to-cart', DEFAULTS.sessionBAddToCart), marker: v('session-b-marker', DEFAULTS.sessionBMarker) },
    // "none" disables the logged-in journey (an empty input falls back to the default).
    loginPath: v('login-path', DEFAULTS.loginPath) === 'none' ? '' : v('login-path', DEFAULTS.loginPath),
    loginMarker: v('login-marker', DEFAULTS.loginMarker),
    timeoutMs: Number(v('timeout-ms', DEFAULTS.timeoutMs)),
  };
}

export function assertAllowed(url: URL, allowedHosts: string[]): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RefusedTargetError(`Refused target "${url.protocol}" URL: only http and https are allowed.`);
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

type Jar = Map<string, string>;

export class Checker {
  readonly secrets = new Set<string>();
  constructor(readonly cfg: Config) {
    assertAllowed(new URL(cfg.baseUrl), cfg.allowedHosts);
  }

  private remember(setCookies: string[], jar?: Jar) {
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value) this.secrets.add(value);
      if (jar) jar.set(name, value);
    }
  }

  async get(path: string, jar?: Jar, hops = 0): Promise<{ res: Response; body: string }> {
    const url = new URL(path, this.cfg.baseUrl);
    assertAllowed(url, this.cfg.allowedHosts);
    const headers: Record<string, string> = { 'user-agent': 'woo-cache-check/1.0', accept: 'text/html' };
    if (jar && jar.size) headers.cookie = [...jar].map(([k, val]) => `${k}=${val}`).join('; ');
    // Manual redirects so every hop is checked against the allowlist.
    const res = await fetch(url, { redirect: 'manual', headers, signal: AbortSignal.timeout(this.cfg.timeoutMs) });
    this.remember(res.headers.getSetCookie(), jar);
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.arrayBuffer();
      if (hops >= 5) throw new Error(`Too many redirects from ${url.pathname}`);
      return this.get(new URL(loc, url).href, jar, hops + 1);
    }
    return { res, body: await res.text() };
  }

  private observe(n: number, res: Response): Observation {
    const keep = new Set(['cache-control', 'set-cookie', ...this.cfg.hitRules.map((r) => r.header)]);
    const headers: Record<string, string> = {};
    res.headers.forEach((val, k) => {
      if (keep.has(k)) headers[k] = val;
    });
    return { n, status: res.status, decision: isHit(res.headers, this.cfg.hitRules) ? 'HIT' : 'BYPASS', headers: redactHeaders(headers) };
  }

  private async repeatGet(path: string, jar?: Jar) {
    const obs: Observation[] = [];
    let body = '';
    for (let n = 1; n <= this.cfg.repeat; n++) {
      const r = await this.get(path, jar);
      obs.push(this.observe(n, r.res));
      body = r.body;
    }
    return { obs, body };
  }

  async run(): Promise<Report> {
    const c = this.cfg;
    const results: CheckResult[] = [];
    const add = (r: Omit<CheckResult, 'actual'> & { actual?: string }) =>
      results.push({ actual: r.observations.at(-1)?.decision ?? '-', ...r });

    // 1. Anonymous catalog: warm-up request(s), then the last request must be a HIT and no HIT may replay a cookie.
    for (const path of c.catalogPaths) {
      const { obs } = await this.repeatGet(path);
      const last = obs.at(-1)!;
      const leaking = obs.filter((o) => o.decision === 'HIT' && 'set-cookie' in o.headers);
      const ok200 = obs.every((o) => o.status === 200);
      const pass = ok200 && last.decision === 'HIT' && leaking.length === 0;
      add({
        journey: 'catalog',
        name: `Anonymous catalog ${path}`,
        path,
        expected: 'HIT after warm-up, no Set-Cookie on HIT',
        pass,
        detail: !ok200
          ? `Non-200 status: ${obs.map((o) => o.status).join(', ')}`
          : leaking.length
            ? `Cached response replays Set-Cookie on request ${leaking.map((o) => o.n).join(', ')}: a session cookie can leak to every visitor`
            : last.decision === 'HIT'
              ? `HIT on request ${obs.findIndex((o) => o.decision === 'HIT') + 1} of ${obs.length}`
              : `No HIT after ${obs.length} requests: no hit rule matched`,
        observations: obs,
      });
    }

    // 2. Session separation: two fictional shoppers each add a different product, then view the cart.
    const jarA: Jar = new Map();
    const jarB: Jar = new Map();
    await this.get(c.sessionA.addToCart, jarA);
    await this.get(c.sessionB.addToCart, jarB);
    for (const [label, jar, own, other] of [
      ['A', jarA, c.sessionA.marker, c.sessionB.marker],
      ['B', jarB, c.sessionB.marker, c.sessionA.marker],
    ] as const) {
      const { obs, body } = await this.repeatGet(c.cartPath, jar);
      const sawOwn = body.includes(own);
      const sawOther = body.includes(other);
      const hit = obs.some((o) => o.decision === 'HIT');
      add({
        journey: 'session-separation',
        name: `Session ${label} sees only its own cart`,
        path: c.cartPath,
        expected: `BYPASS, shows "${own}", never "${other}"`,
        pass: sawOwn && !sawOther && !hit,
        detail: sawOther
          ? `Session ${label} saw the other session's item "${other}"`
          : !sawOwn
            ? `Session ${label} did not see its own item "${own}"`
            : hit
              ? 'Cart was served from cache'
              : 'Own item only, never cached',
        observations: obs,
      });
    }

    // 3. Logged-in journey: account page and catalog must bypass for a logged-in user; anonymous must not see the account.
    if (c.loginPath) {
      const jarL: Jar = new Map();
      await this.get(c.loginPath, jarL);
      const acct = await this.repeatGet(c.accountPath, jarL);
      const acctHit = acct.obs.some((o) => o.decision === 'HIT');
      add({
        journey: 'logged-in',
        name: 'Logged-in account page bypasses cache',
        path: c.accountPath,
        expected: `BYPASS, shows "${c.loginMarker}"`,
        pass: !acctHit && acct.body.includes(c.loginMarker),
        detail: acctHit ? 'Account page was served from cache' : acct.body.includes(c.loginMarker) ? 'Bypassed, logged-in content shown' : `Login marker "${c.loginMarker}" not found`,
        observations: acct.obs,
      });
      const anon = await this.repeatGet(c.accountPath);
      const leak = anon.body.includes(c.loginMarker);
      add({
        journey: 'logged-in',
        name: 'Anonymous visitor never sees the logged-in account',
        path: c.accountPath,
        expected: `no "${c.loginMarker}"`,
        actual: leak ? 'LEAK' : 'no leak',
        pass: !leak,
        detail: leak ? 'Anonymous request received the logged-in account page' : 'Logged-in content not visible to anonymous visitor',
        observations: anon.obs,
      });
      const cat = await this.repeatGet(c.catalogPaths[0] ?? '/', jarL);
      const catHit = cat.obs.some((o) => o.decision === 'HIT');
      add({
        journey: 'logged-in',
        name: `Logged-in catalog ${c.catalogPaths[0] ?? '/'} bypasses cache`,
        path: c.catalogPaths[0] ?? '/',
        expected: 'BYPASS',
        pass: !catHit,
        detail: catHit ? 'Logged-in user was served the shared cached page' : 'Bypassed for logged-in user',
        observations: cat.obs,
      });
    }

    // 4. Bypass routes, anonymous and with a cart session: never a HIT.
    for (const path of c.bypassPaths) {
      for (const [who, jar] of [
        ['anonymous', undefined],
        ['session A', jarA],
      ] as const) {
        const { obs } = await this.repeatGet(path, jar);
        const hits = obs.filter((o) => o.decision === 'HIT');
        add({
          journey: 'bypass',
          name: `${path} bypasses cache (${who})`,
          path,
          expected: 'BYPASS on every request',
          actual: hits.length ? 'HIT' : 'BYPASS',
          pass: hits.length === 0,
          detail: hits.length ? `HIT on request ${hits.map((o) => o.n).join(', ')} of ${obs.length}` : `${obs.length} of ${obs.length} bypassed`,
          observations: obs,
        });
      }
    }

    const failed = results.filter((r) => !r.pass).length;
    return {
      tool: 'woo-cache-check',
      target: new URL(c.baseUrl).origin,
      ok: failed === 0,
      passed: results.length - failed,
      failed,
      generatedAt: new Date().toISOString(),
      rules: c.hitRules.map((r) => `${r.header}: ${r.pattern.source}`),
      results,
    };
  }

  // Final safety net: strip every cookie value this run ever received from any text we emit.
  scrub(text: string): string {
    let out = text;
    for (const s of this.secrets) if (s.length >= 4) out = out.split(s).join('[redacted]');
    return out;
  }
}

export function toMarkdown(r: Report): string {
  const rows = r.results.map(
    (x) => `| ${x.pass ? 'PASS' : 'FAIL'} | ${x.journey} | \`${x.path}\` | ${x.name} | ${x.actual} | ${x.detail.replace(/\|/g, '\\|')} |`,
  );
  return [
    `### woo-cache-check: ${r.ok ? 'PASS' : 'FAIL'} (${r.passed} passed, ${r.failed} failed)`,
    '',
    `Target: \`${r.target}\``,
    '',
    '| Result | Journey | Path | Check | Decision | Detail |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'Cookie, Set-Cookie, Authorization and session header values are redacted.',
  ].join('\n');
}
