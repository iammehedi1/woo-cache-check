import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  webServer: [
    { command: 'node fixture/store.mjs --mode correct --port 10510', url: 'http://127.0.0.1:10510/healthz', reuseExistingServer: false },
    { command: 'node fixture/store.mjs --mode misconfigured --port 10511', url: 'http://127.0.0.1:10511/healthz', reuseExistingServer: false },
  ],
});
