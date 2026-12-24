import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  // GitHub's runners for private repositories have few cores, and each worker reads real receipts.
  workers: process.env.CI ? 2 : 6,
  forbidOnly: Boolean(process.env.CI),
  timeout: 30_000,
  use: { browserName: 'chromium', trace: 'retain-on-failure' },
});
