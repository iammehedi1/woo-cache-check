import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildConfig, Checker } from '../src/check.ts';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
let pageUrl = '';
let emptyUrl = '';

// Builds the Pages report the way CI does. The "woo-*" inputs here come from the simulation (CI uses real WooCommerce).
test.beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'woo-cache-report-'));
  const inDir = join(dir, 'reports');
  execFileSync('mkdir', ['-p', inDir]);
  for (const [name, port] of [['sim-pass', 10510], ['sim-fail', 10511]] as const) {
    const r = await new Checker(buildConfig((n) => (n === 'base-url' ? `http://127.0.0.1:${port}` : undefined))).run();
    writeFileSync(join(inDir, `${name}.json`), JSON.stringify(r));
  }
  const correctWithSkip = await new Checker(
    buildConfig((n) => (n === 'base-url' ? 'http://127.0.0.1:10510' : n === 'store-api-path' ? '/wp-json/missing/' : undefined)),
  ).run();
  writeFileSync(join(inDir, 'woo-correct.json'), JSON.stringify(correctWithSkip));
  copyFileSync(join(inDir, 'sim-fail.json'), join(inDir, 'woo-leaky.json'));
  writeFileSync(join(inDir, 'woo-stack.json'), JSON.stringify({ wordpress: '0.0-test', woocommerce: '0.0-test', php: '0', nginx: '0', mariadb: '0', correct: 'http://127.0.0.1:10520', leaky: 'http://127.0.0.1:10521' }));
  copyFileSync('lab/nginx/correct.conf', join(inDir, 'correct.conf'));
  copyFileSync('lab/nginx/leaky.conf', join(inDir, 'leaky.conf'));
  writeFileSync(join(inDir, 'refused.json'), JSON.stringify({ target: 'https://example.com', outcome: 'failure', result: 'refused' }));
  const build = (from: string, to: string) =>
    execFileSync(process.execPath, ['scripts/build-report.mjs', '--in', from, '--out', to], { env: { ...process.env, GITHUB_SHA: SHA, GITHUB_RUN_ID: '1', GITHUB_RUN_NUMBER: '1' } });
  build(inDir, join(dir, 'site'));
  build(join(dir, 'missing'), join(dir, 'empty'));
  pageUrl = pathToFileURL(join(dir, 'site', 'index.html')).href;
  emptyUrl = pathToFileURL(join(dir, 'empty', 'index.html')).href;
});

test('report shows commit, run link, verdict, both placards and the critical leaks', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(pageUrl);
  await expect(page.getByRole('link', { name: SHA.slice(0, 12) }).first()).toHaveAttribute('href', new RegExp(`commit/${SHA}$`));
  await expect(page.getByRole('link', { name: 'Run 1', exact: true })).toHaveAttribute('href', /actions\/runs\/1$/);
  await expect(page.locator('.lede')).toContainText('passed the correct config and failed the leaky one');
  await expect(page.getByRole('heading', { name: 'Leaky config (expected failure)' })).toBeVisible();
  await expect(page.locator('#result .placard-fail .stamp')).toHaveText(/Fail/);
  await expect(page.locator('.leaks > li').first()).toContainText('Fictional Mug');
  await expect(page.locator('.conf mark.ln').filter({ hasText: 'fastcgi_ignore_headers Cache-Control Expires Set-Cookie' })).toHaveCount(1);
  await expect(page.locator('.files a').first()).toHaveAttribute('href', /^evidence\//);
  expect(errors).toEqual([]);
});

test('header decoder runs the profile code in the browser', async ({ page }) => {
  await page.goto(pageUrl);
  await expect(page.locator('#dec-output')).toContainText('pick an example');
  await page.getByRole('button', { name: 'nginx HIT with Set-Cookie' }).click();
  await expect(page.locator('#dec-output')).toContainText('Served from a shared cache');
  await expect(page.locator('#dec-output .sev-critical')).toContainText('Critical');
  await page.getByRole('button', { name: 'LiteSpeed private hit' }).click();
  await expect(page.locator('#dec-output')).toContainText('Not served from a shared cache');
  await page.locator('#dec-input').fill('just some words');
  await expect(page.locator('#dec-output [role=alert]')).toContainText('No header lines found');
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('#dec-input')).toBeFocused();
});

test('missing inputs render empty states, not a broken page', async ({ page }) => {
  await page.goto(emptyUrl);
  await expect(page.locator('.lede')).toContainText('Incomplete');
  await expect(page.locator('.placard-missing')).toHaveCount(4);
});

test('390px: no horizontal scroll; keyboard: skip link first, every stop has a visible focus style', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(pageUrl);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to report' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Tab');
    const outline = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const s = getComputedStyle(el);
      return `${el.tagName} ${s.outlineStyle} ${s.outlineWidth}`;
    });
    expect(outline, outline).toMatch(/ solid [1-9]/);
  }
});

test('journey headings count skipped checks truthfully', async ({ page }) => {
  await page.goto(pageUrl);
  await expect(page.locator('#correct-session-separation .count')).toHaveText('4 of 5 passed, 1 skipped');
});

test('decoder accepts header names with token punctuation', async ({ page }) => {
  await page.goto(pageUrl);
  await page.locator('#dec-input').fill('x_custom: HIT');
  await expect(page.locator('#dec-output')).not.toContainText('No header lines found');
});

test('report escapes HTML in commit and repository values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'woo-cache-report-xss-'));
  const inDir = join(dir, 'reports');
  mkdirSync(inDir, { recursive: true });
  const out = join(dir, 'site');
  execFileSync(process.execPath, ['scripts/build-report.mjs', '--in', inDir, '--out', out], {
    env: {
      ...process.env,
      GITHUB_SHA: '"><script>alert(1)</script>',
      GITHUB_RUN_ID: '1',
      GITHUB_SERVER_URL: 'https://github.com/"onmouseover="x',
      GITHUB_REPOSITORY: 'octo/repo',
    },
  });
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  expect(html).not.toContain('"><script>alert(1)</script>');
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(html).not.toContain('"onmouseover="x');
});

test('report rejects non-http server URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'woo-cache-report-scheme-'));
  const inDir = join(dir, 'reports');
  mkdirSync(inDir, { recursive: true });
  const out = join(dir, 'site');
  execFileSync(process.execPath, ['scripts/build-report.mjs', '--in', inDir, '--out', out], {
    env: {
      ...process.env,
      GITHUB_SHA: '0123456789abcdef',
      GITHUB_RUN_ID: '',
      GITHUB_SERVER_URL: 'javascript:alert(1)',
      GITHUB_REPOSITORY: 'octo/project',
    },
  });
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  expect(html).not.toContain('javascript:');
  expect(html).toContain('https://github.com/octo/project');
});

test('journey headings include warnings and skipped checks when failures exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'woo-cache-report-counts-'));
  const inDir = join(dir, 'reports');
  mkdirSync(inDir, { recursive: true });
  const out = join(dir, 'site');
  const mk = (id: string, status: string, severity: string) => ({
    id,
    journey: 'catalog',
    severity,
    name: id,
    path: '/',
    expected: 'HIT',
    actual: 'BYPASS',
    status,
    pass: status !== 'fail',
    detail: 'detail',
    observations: [],
  });
  const report = {
    tool: 'woo-cache-check',
    version: '1.1.0',
    target: 'http://127.0.0.1:10521',
    ok: false,
    passed: 1,
    failed: 1,
    warned: 1,
    skipped: 1,
    generatedAt: '2026-12-16T00:00:00.000Z',
    layers: [],
    rules: [],
    results: [mk('catalog-hit', 'fail', 'medium'), mk('vary', 'warn', 'low'), mk('store-api-session-separation', 'skip', 'high')],
  };
  writeFileSync(join(inDir, 'woo-leaky.json'), JSON.stringify(report));
  execFileSync(process.execPath, ['scripts/build-report.mjs', '--in', inDir, '--out', out], {
    env: { ...process.env, GITHUB_SHA: '0123456789abcdef', GITHUB_RUN_ID: '', GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' },
  });
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  expect(html).toContain('1 of 3 failed, 1 warning, 1 skipped');
});
