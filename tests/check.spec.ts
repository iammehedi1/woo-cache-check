import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfig, Checker, parseRules, redactHeaders, isHit, RefusedTargetError, type Report } from '../src/check.ts';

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
  const files = { report: join(dir, 'report.json'), output: join(dir, 'output'), summary: join(dir, 'summary.md') };
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: files.output, GITHUB_STEP_SUMMARY: files.summary, 'INPUT_REPORT-PATH': files.report };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  const p = spawnSync(process.execPath, ['dist/index.js'], { env, encoding: 'utf8' });
  const read = (f: string) => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  return { status: p.status, stdout: p.stdout + p.stderr, report: read(files.report), output: read(files.output), summary: read(files.summary) };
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
    expect(decision(r, 'Session B sees only its own cart').detail).toContain('other session');
    expect(decision(r, 'Anonymous catalog /').detail).toContain('Set-Cookie');
    expect(decision(r, 'Anonymous visitor never sees the logged-in account').pass).toBe(false);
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
    expect(a.summary).toContain('woo-cache-check: PASS');
  });

  test('exits non-zero on the misconfigured store', () => {
    const a = runAction({ 'base-url': BROKEN });
    expect(a.status).toBe(1);
    expect(a.output).toContain('result=fail');
    expect(a.stdout).toContain('::error title=Session B sees only its own cart::');
  });

  test('no cookie or session value appears in any output', async ({ request }) => {
    const runs = [runAction({ 'base-url': CORRECT }), runAction({ 'base-url': BROKEN })];
    const issued: string[] = [
      ...(await (await request.get(`${CORRECT}/__sim/issued`)).json()),
      ...(await (await request.get(`${BROKEN}/__sim/issued`)).json()),
    ];
    expect(issued.length).toBeGreaterThan(4);
    expect(runs[1].report).toContain('"set-cookie": "[redacted]"'); // the leaked cookie was observed, value hidden
    for (const a of runs) {
      const all = a.stdout + a.report + a.output + a.summary;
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
