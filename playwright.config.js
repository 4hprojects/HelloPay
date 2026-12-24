import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  workers: 6,
  forbidOnly: Boolean(process.env.CI),
  timeout: 30_000,
  use: { browserName: 'chromium', trace: 'retain-on-failure' },
});
