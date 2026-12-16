import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfig, Checker, parseRules, redactHeaders, isHit, RefusedTargetError, type Report } from '../src/check.ts';
import { execute } from '../src/run.ts';

const CORRECT = 'http://127.0.0.1:10510';
const BROKEN = 'http://127.0.0.1:10511';

const cfg = (inputs: Record<string, string>) => buildConfig((n) => inputs[n]);
const run = (inputs: Record<string, string>) => new Checker(cfg(inputs)).run();
const decision = (r: Report, name: string) => {
  const x = r.results.find((y) => y.name === name);
  if (!x) throw new Error(`no check named ${name}`);
  return x;
};

// Runs the bundled action exactly as GitHub would: node dist/index.js with INPUT_* env vars.
function runAction(inputs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'woo-cache-check-'));
  const files = { report: join(dir, 'report.json'), output: join(dir, 'output'), summary: join(dir, 'summary.md'), junit: join(dir, 'out/junit.xml'), sarif: join(dir, 'out/results.sarif') };
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    GITHUB_OUTPUT: files.output,
    GITHUB_STEP_SUMMARY: files.summary,
    GITHUB_WORKFLOW_REF: 'octo/shop/.github/workflows/cache.yml@refs/heads/main',
    'INPUT_REPORT-PATH': files.report,
    'INPUT_JUNIT-PATH': files.junit,
    'INPUT_SARIF-PATH': files.sarif,
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  const p = spawnSync(process.execPath, ['dist/index.js'], { env, encoding: 'utf8' });
  const read = (f: string) => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  return { status: p.status, stdout: p.stdout + p.stderr, report: read(files.report), output: read(files.output), summary: read(files.summary), junit: read(files.junit), sarif: read(files.sarif) };
}

test.describe('cache decision per route', () => {
  test('correct store: catalog HIT, cart/checkout/account BYPASS, sessions separate', async () => {
    const r = await run({ 'base-url': CORRECT });
    expect(r.failed, JSON.stringify(r.results.filter((x) => !x.pass), null, 2)).toBe(0);
    for (const p of ['/', '/shop/', '/product/fictional-mug/']) {
      const c = decision(r, `Anonymous catalog ${p}`);
      expect(c.actual).toBe('HIT');
    }
    for (const p of ['/cart/', '/checkout/', '/my-account/']) {
      for (const who of ['anonymous', 'session A']) {
        const c = decision(r, `${p} bypasses cache (${who})`);
        expect(c.observations.map((o) => o.decision)).toEqual(['BYPASS', 'BYPASS', 'BYPASS']);
        expect(c.pass).toBe(true);
      }
    }
    expect(decision(r, 'Session A sees only its own cart').pass).toBe(true);
    expect(decision(r, 'Session B sees only its own cart').pass).toBe(true);
    expect(decision(r, 'Logged-in catalog / bypasses cache').actual).toBe('BYPASS');
  });

  test('misconfigured store is reported as failure with the right reasons', async () => {
    const r = await run({ 'base-url': BROKEN });
    expect(r.ok).toBe(false);
    expect(decision(r, '/cart/ bypasses cache (anonymous)').actual).toBe('HIT');
    expect(decision(r, '/checkout/ bypasses cache (session A)').pass).toBe(false);
    expect(decision(r, 'Session B sees only its own cart').detail).toContain('other shopper');
    expect(decision(r, 'Anonymous visitor never sees the logged-in account').pass).toBe(false);
    const sc = decision(r, 'No cached response sets a cookie');
    expect(sc.status).toBe('fail');
    expect(sc.severity).toBe('critical');
    expect(sc.detail).toContain('wp_woocommerce_session_sim');
    for (const name of ['Cart fragments (wc-ajax) never cached or shared', 'Store API cart never cached or shared']) {
      expect(decision(r, name).actual, name).toBe('LEAK');
      expect(decision(r, name).severity).toBe('critical');
    }
    expect(decision(r, 'utm_* parameters share the cache entry of /shop/').status).toBe('warn');
    expect(r.warned).toBe(1);
    const replay = decision(r, "A new shopper never receives another shopper's session cookie");
    expect(replay.status).toBe('fail');
    expect(replay.detail).toContain('wp_woocommerce_session_sim');
    expect(replay.detail).not.toContain('cart_hash'); // same items, same hash: not a session identifier
  });

  test('correct store: utm values reuse the cache entry, fragments and Store API bypass, no session replay', async () => {
    const r = await run({ 'base-url': CORRECT });
    expect(decision(r, 'utm_* parameters share the cache entry of /shop/').status).toBe('pass');
    expect(decision(r, 'Store API cart never cached or shared').observations).toHaveLength(6);
    expect(decision(r, "A new shopper never receives another shopper's session cookie").status).toBe('pass');
    expect(decision(r, 'No cached response sets a cookie').status).toBe('pass');
    expect(r.layers).toEqual(['generic (x-cache)']);
    expect(r.version).toMatch(/^1\.\d+\.\d+$/);
  });

  test('strict mode turns warnings into failures', async () => {
    const r = await run({ 'base-url': BROKEN, strict: 'true', 'login-path': 'none' });
    expect(decision(r, 'utm_* parameters share the cache entry of /shop/').status).toBe('fail');
    expect(r.warned).toBe(0);
  });

  test('WooCommerce login form: nonce from a cache-busting URL, then POST', async () => {
    const good = await run({ 'base-url': CORRECT, 'login-username': 'fictional-alex', 'login-password': 'fixture-only-pass' });
    expect(decision(good, 'Logged-in account page bypasses cache').status).toBe('pass');
    const bad = await run({ 'base-url': CORRECT, 'login-username': 'fictional-alex', 'login-password': 'wrong-pass' });
    expect(decision(bad, 'Logged-in account page bypasses cache').detail).toContain('did not set a wordpress_logged_in_ cookie');
    expect(decision(bad, 'Logged-in catalog / bypasses cache').status).toBe('skip');
  });

  test('paths set to none are skipped, and a 404 endpoint is reported as skipped', async () => {
    const r = await run({ 'base-url': CORRECT, 'fragments-path': 'none', 'store-api-path': '/wp-json/missing/', 'utm-check': 'false', 'login-path': 'none' });
    expect(r.results.some((x) => x.id === 'cart-fragments-session-separation')).toBe(false);
    expect(r.results.some((x) => x.id === 'utm-cache-key')).toBe(false);
    const storeApi = r.results.find((x) => x.id === 'store-api-session-separation');
    expect(storeApi?.status).toBe('skip');
    expect(storeApi?.actual).toBe('404');
    expect(r.skipped).toBe(1);
  });

  test('invalid inputs are rejected with a clear message', () => {
    expect(() => cfg({ 'base-url': CORRECT, repeat: '1' })).toThrow(/repeat/);
    expect(() => cfg({ 'base-url': CORRECT, 'cache-profile': 'akamai' })).toThrow(/Unknown cache-profile "akamai"/);
    expect(() => cfg({ 'base-url': CORRECT, strict: 'maybe' })).toThrow(/strict/);
    expect(() => cfg({ 'base-url': CORRECT, 'login-username': 'x' })).toThrow(/login-password/);
    expect(() => cfg({ 'base-url': CORRECT, 'timeout-ms': '5' })).toThrow(/timeout-ms/);
  });

  test('custom hit rules decide the result: a rule that never matches fails catalog checks', async () => {
    const r = await run({ 'base-url': CORRECT, 'hit-rules': 'cf-cache-status: ^HIT$', 'login-path': 'none' });
    expect(decision(r, 'Anonymous catalog /shop/').pass).toBe(false);
    expect(r.results.some((x) => x.journey === 'logged-in')).toBe(false);
  });
});

test.describe('bundled action (dist/index.js)', () => {
  test('passes on the correct store and sets outputs', () => {
    const a = runAction({ 'base-url': CORRECT });
    expect(a.status, a.stdout).toBe(0);
    expect(a.output).toContain('result=pass');
    expect(JSON.parse(a.report).ok).toBe(true);
    expect(a.summary).toMatch(/woo-cache-check 1\.\d+\.\d+: PASS/);
    expect(a.output).toContain('layers=generic (x-cache)');
    expect(a.junit).toContain('failures="0"');
    expect(JSON.parse(a.sarif).runs[0].results).toEqual([]);
  });

  test('writes JUnit and SARIF with failures pointing at the calling workflow', () => {
    const a = runAction({ 'base-url': BROKEN });
    expect(a.output).toMatch(/junit-path=.*junit\.xml/);
    expect(a.junit.match(/<testcase /g)?.length).toBe(JSON.parse(a.report).results.length);
    expect(a.junit).toContain('<failure message="Session B saw the other shopper');
    const sarif = JSON.parse(a.sarif);
    expect(sarif.version).toBe('2.1.0');
    const results = sarif.runs[0].results;
    expect(results.length).toBe(JSON.parse(a.report).failed + JSON.parse(a.report).warned);
    expect(results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('.github/workflows/cache.yml');
    const ruleIds = sarif.runs[0].tool.driver.rules.map((x: { id: string }) => x.id);
    expect(new Set(ruleIds).size).toBe(ruleIds.length);
    for (const x of results) expect(ruleIds).toContain(x.ruleId);
  });

  test('exits non-zero on the misconfigured store', () => {
    const a = runAction({ 'base-url': BROKEN });
    expect(a.status).toBe(1);
    expect(a.output).toContain('result=fail');
    expect(a.stdout).toContain('::error title=Session B sees only its own cart::[critical]');
    expect(a.stdout).toContain('::warning title=utm_* parameters share the cache entry of /shop/::');
    expect(a.output).toContain('warned=1');
  });

  test('no cookie, session value or password appears in any output', async ({ request }) => {
    const login = { 'login-username': 'fictional-alex', 'login-password': 'fixture-only-pass' };
    const runs = [runAction({ 'base-url': CORRECT, ...login }), runAction({ 'base-url': BROKEN, ...login })];
    const issued: string[] = [
      ...(await (await request.get(`${CORRECT}/__sim/issued`)).json()),
      ...(await (await request.get(`${BROKEN}/__sim/issued`)).json()),
    ];
    expect(issued.length).toBeGreaterThan(4);
    expect(runs[1].report).toContain('"set-cookie": "[redacted]"'); // the leaked cookie was observed, value hidden
    for (const a of runs) {
      const all = a.stdout + a.report + a.output + a.summary + a.junit + a.sarif;
      expect(all).not.toContain('fixture-only-pass');
      for (const v of issued) expect(all).not.toContain(v);
      expect(all).not.toMatch(/(wp_woocommerce_session_sim|wordpress_logged_in_sim)=\w/);
    }
  });
});

test.describe('target allowlist', () => {
  test('refuses hosts that are not allowlisted, before any request', () => {
    for (const url of ['https://example.com', 'http://127.0.0.2:10510', 'http://localhost.example.com', 'file:///etc/hosts']) {
      expect(() => new Checker(cfg({ 'base-url': url })), url).toThrow(RefusedTargetError);
    }
  });

  test('custom allowlist replaces the default', () => {
    expect(() => new Checker(cfg({ 'base-url': CORRECT, 'allowed-hosts': 'staging.example.test' }))).toThrow(RefusedTargetError);
    expect(() => new Checker(cfg({ 'base-url': 'https://staging.example.test', 'allowed-hosts': 'staging.example.test' }))).not.toThrow();
  });

  test('refuses a redirect to a non-allowlisted host', async () => {
    await expect(run({ 'base-url': CORRECT, 'catalog-paths': '/redirect-out/' })).rejects.toThrow(/Refused target host "example.invalid"/);
  });

  test('bundled action reports refused and exits non-zero', () => {
    const a = runAction({ 'base-url': 'https://example.com' });
    expect(a.status).toBe(1);
    expect(a.output).toContain('result=refused');
    expect(a.stdout).toContain('Refused target host "example.com"');
  });
});

test.describe('helpers', () => {
  test('parseRules keeps commas inside the regex and rejects bad lines', () => {
    const [r] = parseRules('age: ^\\d{1,3}$');
    expect(r.header).toBe('age');
    expect(r.pattern.test('42')).toBe(true);
    expect(() => parseRules('no-colon-here')).toThrow(/Invalid hit rule/);
  });

  test('isHit matches any rule case-insensitively', () => {
    const rules = parseRules('x-cache: \\bhit\\b\nage: ^[1-9]');
    expect(isHit(new Headers({ 'X-Cache': 'Hit from edge' }), rules)).toBe(true);
    expect(isHit(new Headers({ age: '0', 'x-cache': 'MISS' }), rules)).toBe(false);
    expect(isHit(new Headers({ age: '12' }), rules)).toBe(true);
  });

  test('redactHeaders hides cookie, auth and session headers', () => {
    const out = redactHeaders({ cookie: 'a=1', 'set-cookie': 'b=2', authorization: 'Bearer x', 'x-wc-session': 's', 'x-cache': 'HIT' });
    expect(out).toEqual({ cookie: '[redacted]', 'set-cookie': '[redacted]', authorization: '[redacted]', 'x-wc-session': '[redacted]', 'x-cache': 'HIT' });
  });
});

test.describe('hardening regressions', () => {
  test('parseRules rejects invalid header names, empty regexes and malformed regexes before any request', () => {
    expect(() => parseRules('bad header: HIT')).toThrow(/Invalid hit rule/);
    expect(() => parseRules('x-cache:')).toThrow(/Invalid hit rule/);
    expect(() => parseRules('x-cache: [')).toThrow(/Invalid hit rule/);
    expect(parseRules('x-custom_header: HIT')[0].header).toBe('x-custom_header');
  });

  test('base URL credentials are refused without echoing the password', () => {
    const inputs = { 'base-url': 'http://user:supersecret@127.0.0.1:10510' };
    expect(() => new Checker(cfg(inputs))).toThrow(RefusedTargetError);
    let message = '';
    try {
      new Checker(cfg(inputs));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain('supersecret');
    const a = runAction(inputs);
    expect(a.status).toBe(1);
    expect(a.output).toContain('result=refused');
    expect(a.stdout + a.report + a.summary).not.toContain('supersecret');
  });

  test('cookies cleared with Max-Age=0 or a past Expires date are removed from the jar', async () => {
    for (const clear of ['Max-Age=0', 'Expires=Wed, 21 Oct 2015 07:28:00 GMT']) {
      let posts = 0;
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://store.invalid');
        const cookie = req.headers.cookie ?? '';
        req.resume();
        if (req.method === 'POST' && url.pathname === '/my-account/') {
          posts++;
          res.writeHead(302, { location: '/my-account/', 'set-cookie': ['wordpress_logged_in_sim=tok123; Path=/'] });
          res.end();
          return;
        }
        if (url.pathname === '/my-account/') {
          if (cookie.includes('wordpress_logged_in_sim=tok123')) {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS', 'set-cookie': [`wordpress_logged_in_sim=tok123; Path=/; ${clear}`] });
            res.end('<p>LOGGED_IN</p>');
          } else if (url.searchParams.has('wcc-login')) {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
            res.end('<form><input type="hidden" name="woocommerce-login-nonce" value="n1" /><input name="username" /><input name="password" /></form>');
          } else {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
            res.end('<p>LOGIN_FORM</p>');
          }
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
        res.end('<p>other</p>');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const r = await run({
          'base-url': `http://127.0.0.1:${port}`,
          'login-username': 'u',
          'login-password': 'secret-pass',
          'login-marker': 'LOGGED_IN',
          'catalog-paths': '/',
          'bypass-paths': '/cart/',
          'fragments-path': 'none',
          'store-api-path': 'none',
          'utm-check': 'false',
          repeat: '2',
        });
        const acct = decision(r, 'Logged-in account page bypasses cache');
        expect(acct.detail, clear).toContain('did not set a wordpress_logged_in_ cookie');
        expect(acct.status, clear).toBe('fail');
        expect(posts, clear).toBeGreaterThan(0);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    }
  });

  test('malformed Max-Age attributes do not delete a cookie', async () => {
    for (const attr of ['Max-Age', 'Max-Age=']) {
      let posts = 0;
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://store.invalid');
        const cookie = req.headers.cookie ?? '';
        req.resume();
        if (req.method === 'POST' && url.pathname === '/my-account/') {
          posts++;
          res.writeHead(302, { location: '/my-account/', 'set-cookie': [`wordpress_logged_in_sim=tok123; Path=/; ${attr}`] });
          res.end();
          return;
        }
        if (url.pathname === '/my-account/') {
          if (cookie.includes('wordpress_logged_in_sim=tok123')) {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
            res.end('<p>LOGGED_IN</p>');
          } else if (url.searchParams.has('wcc-login')) {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
            res.end('<form><input type="hidden" name="woocommerce-login-nonce" value="n1" /><input name="username" /><input name="password" /></form>');
          } else {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
            res.end('<p>LOGIN_FORM</p>');
          }
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'x-cache': 'BYPASS' });
        res.end('<p>other</p>');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const r = await run({
          'base-url': `http://127.0.0.1:${port}`,
          'login-username': 'u',
          'login-password': 'secret-pass',
          'login-marker': 'LOGGED_IN',
          'catalog-paths': '/',
          'bypass-paths': '/cart/',
          'fragments-path': 'none',
          'store-api-path': 'none',
          'utm-check': 'false',
          repeat: '2',
        });
        const acct = decision(r, 'Logged-in account page bypasses cache');
        expect(acct.status, attr).toBe('pass');
        expect(posts, attr).toBeGreaterThan(0);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    }
  });

  test('a short cookie value matching a report token does not corrupt JSON, JUnit or SARIF output', async () => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, {
        'content-type': 'text/html',
        'cache-control': 'no-store',
        'x-cache': 'BYPASS',
        'x-debug': 'leakme-not-in-output',
        version: 'leakme-not-in-output',
        id: 'leakme-not-in-output',
        'set-cookie': ['session_marker=leakme-not-in-output; Path=/', 'session_flag=true; Path=/', 'session_state=pass; Path=/'],
      });
      res.end('<p>ok</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const dir = mkdtempSync(join(tmpdir(), 'woo-cache-check-scrub-'));
      const inputs: Record<string, string> = {
        'base-url': `http://127.0.0.1:${port}`,
        'hit-rules': 'x-debug: leakme-not-in-output\nversion: leakme-not-in-output\nid: leakme-not-in-output',
        'login-path': 'none',
        'catalog-paths': '/',
        'bypass-paths': '/cart/',
        'fragments-path': 'none',
        'store-api-path': 'none',
        'utm-check': 'false',
        repeat: '2',
        'junit-path': join(dir, 'junit.xml'),
        'sarif-path': join(dir, 'results.sarif'),
      };
      const out = await execute((n) => inputs[n], undefined, '');
      expect(out.result, out.error).toBe('fail');
      expect(out.json, out.error).toBeDefined();
      const report = JSON.parse(out.json!) as Report;
      expect(report.ok).toBe(false);
      expect(report.results.some((x) => x.status === 'fail')).toBe(true);
      expect(report.results.find((x) => x.id === 'catalog-hit')?.status).toBe('pass');
      for (const x of report.results) expect(['pass', 'fail', 'warn', 'skip']).toContain(x.status);
      expect(out.json!).not.toContain('leakme-not-in-output');
      expect(out.markdown!).not.toContain('leakme-not-in-output');
      expect(out.json!).toContain('"ok": false');
      const junit = readFileSync(join(dir, 'junit.xml'), 'utf8');
      expect(junit).toContain('<testcase ');
      expect(junit).not.toContain('leakme-not-in-output');
      const sarif = readFileSync(join(dir, 'results.sarif'), 'utf8');
      expect((JSON.parse(sarif) as { version: string }).version).toBe('2.1.0');
      expect(sarif).not.toContain('leakme-not-in-output');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  test('simulation ignores unknown add-to-cart ids instead of crashing', async ({ request }) => {
    for (const id of ['constructor', '__proto__']) {
      const res = await request.get(`${CORRECT}/?add-to-cart=${id}`);
      expect(res.status(), id).toBe(200);
      expect(await res.text()).toContain('Fictional Store');
    }
  });

  test('Store API leak attribution names the shopper that received the other item', async () => {
    const r = await run({
      'base-url': CORRECT,
      'session-a-marker': 'NotPresent',
      'session-b-marker': 'Fictional Mug',
      'fragments-path': 'none',
      'utm-check': 'false',
      'login-path': 'none',
    });
    const api = decision(r, 'Store API cart never cached or shared');
    expect(api.actual).toBe('LEAK');
    expect(api.detail).toContain('Session A received session B\'s cart data ("Fictional Mug")');
  });
});
