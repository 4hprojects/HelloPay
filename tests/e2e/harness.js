import { startApp, stopApp } from '../helpers/fixtures.js';
import { AxeBuilder } from '@axe-core/playwright';
import { test as base, expect } from '@playwright/test';

// Each worker runs its own app on its own port with its own throwaway database.
export const test = base.extend({
  server: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const app = await startApp();
      const server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      await use({ app, url: `http://localhost:${server.address().port}` });
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      await stopApp();
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ server }, use) => use(server.url),
});

export { expect };

export async function expectAccessible(page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  expect(violations.map((item) => `${item.id}: ${item.nodes.map((node) => node.target).join(' | ')}`)).toEqual([]);
}

/** Fail with the names of the elements that stick out, not just a pixel count. */
export async function expectNoOverflow(page) {
  const wide = await page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= limit) {
      return [];
    }
    return [...document.querySelectorAll('body *')]
      .filter((element) => !element.closest('.table-scroll > *') && element.getBoundingClientRect().right > limit + 0.5)
      .map((element) => `${element.tagName}.${element.className} to ${Math.round(element.getBoundingClientRect().right)} of ${limit}`)
      .concat('page is wider than the window');
  });
  expect(wide, page.url()).toEqual([]);
}

export const png = (buffer, name = 'receipt.png') => ({ name, mimeType: 'image/png', buffer });
