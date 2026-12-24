import { startApp, stopApp } from './fixtures.js';
import { after, before } from 'node:test';

export * from './fixtures.js';

/** Give a test file its own app and database, removed when the file ends. */
export function useApp() {
  const context = {};
  before(async () => {
    context.app = await startApp();
  });
  after(stopApp);
  return context;
}
