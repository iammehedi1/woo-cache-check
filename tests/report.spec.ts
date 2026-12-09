import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildConfig, Checker } from '../src/check.ts';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
let page_url = '';

test.beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'woo-cache-report-'));
  for (const [name, port] of [['pass', 10510], ['fail', 10511]] as const) {
    const r = await new Checker(buildConfig((n) => (n === 'base-url' ? `http://127.0.0.1:${port}` : undefined))).run();
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(r));
  }
  writeFileSync(join(dir, 'refused.json'), JSON.stringify({ target: 'https://example.com', outcome: 'failure', result: 'refused' }));
  const site = join(dir, 'site');
  execFileSync(process.execPath, ['scripts/build-report.mjs', '--pass', join(dir, 'pass.json'), '--fail', join(dir, 'fail.json'), '--refused', join(dir, 'refused.json'), '--out', site], {
    env: { ...process.env, GITHUB_SHA: SHA, GITHUB_RUN_ID: '1', GITHUB_RUN_NUMBER: '1' },
  });
  page_url = pathToFileURL(join(site, 'index.html')).href;
});

test('report shows the commit, labels the expected failure and has a run link', async ({ page }) => {
  await page.goto(page_url);
  await expect(page.getByText(SHA)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Misconfigured store: expected failure' })).toBeVisible();
  await expect(page.getByText('Expected failure example.')).toBeVisible();
  await expect(page.getByRole('link', { name: /Run 1 on GitHub Actions/ })).toHaveAttribute('href', /actions\/runs\/1$/);
  await expect(page.locator('.lede')).toContainText('Verified');
});

test('no horizontal scroll at 390px and the skip link is the first tab stop', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(page_url);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to report' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
});
