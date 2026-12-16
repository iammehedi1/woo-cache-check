import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';

const cli = (args: string[], env: Record<string, string> = {}) => {
  const p = spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
  return { code: p.status, out: p.stdout, err: p.stderr };
};

test('exit codes: 0 pass, 1 fail, 2 refused, 3 usage error', () => {
  expect(cli(['--base-url', 'http://127.0.0.1:10510']).code).toBe(0);
  expect(cli(['--base-url', 'http://127.0.0.1:10511']).code).toBe(1);
  const refused = cli(['--base-url', 'https://example.com']);
  expect(refused.code).toBe(2);
  expect(refused.err).toContain('Refused target host "example.com"');
  expect(cli(['--repeat', '3']).code).toBe(3);
  expect(cli(['stray']).code).toBe(3);
});

test('--json prints the redacted report; --help and --version work', () => {
  const r = cli(['--base-url', 'http://127.0.0.1:10511', '--json']);
  const report = JSON.parse(r.out);
  expect(report.tool).toBe('woo-cache-check');
  expect(report.ok).toBe(false);
  expect(r.out).not.toMatch(/wp_woocommerce_session_sim=\w/);
  expect(cli(['--help']).out).toContain('Exit codes: 0 pass, 1 one or more checks failed, 2 target refused');
  expect(cli(['--version']).out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
});

test('password comes from an env var, never argv', () => {
  expect(cli(['--base-url', 'http://127.0.0.1:10510', '--login-password', 'x']).code).toBe(3);
  const r = cli(['--base-url', 'http://127.0.0.1:10510', '--login-username', 'fictional-alex', '--login-password-env', 'SIM_PASS', '--json'], { SIM_PASS: 'fixture-only-pass' });
  expect(r.code).toBe(0);
  expect(r.out).not.toContain('fixture-only-pass');
});

test('credentials in --base-url are refused without echoing the password', () => {
  const r = cli(['--base-url', 'http://user:supersecret@127.0.0.1:10510', '--json']);
  expect(r.code).toBe(2);
  expect(r.out + r.err).not.toContain('supersecret');
});
