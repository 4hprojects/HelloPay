import { expect, expectAccessible, expectNoOverflow, png, test } from './harness.js';
import { makeCheckout, receipt } from '../helpers/fixtures.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { STATES } from '../../src/modules/payments/states.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';

const WIDTHS = [320, 375, 768, 1024, 1440];
const LONG = { orderId: 'ORDER-WITH-A-VERY-LONG-IDENTIFIER-000000000000000000000000001', description: 'Finisher bundle with shirt and medal, size extra large, delivered to a provincial address outside Metro Manila', amountMinor: 20_000_000 };
let orders = 0;
const longOrder = () => ({ ...LONG, orderId: `${LONG.orderId.slice(0, -4)}${String((orders += 1)).padStart(4, '0')}` });

async function reveal(checkout) {
  const method = await PaymentMethod.findOne({ provider: 'maribank' });
  await Payment.updateOne({ _id: checkout.payment._id }, { methodId: method._id, qrShownAt: new Date() });
}

for (const width of WIDTHS) {
  test(`T34: layout and accessibility at ${width}px`, async ({ page, server }) => {
    await page.setViewportSize({ width, height: 900 });
    const checkout = await makeCheckout(server.app, longOrder());
    await page.goto(checkout.path);
    await expect(page.getByText('PHP 200,000.00').first()).toBeVisible();
    await expectNoOverflow(page);
    await expectAccessible(page);
    await reveal(checkout);
    await page.goto(checkout.path);
    await expect(page.getByAltText('Sample QR code for testing')).toBeVisible();
    await expectNoOverflow(page);
    await expectAccessible(page);
    if (width >= 768) {
      return; // summary and QR sit side by side
    }
    const amountTop = (await page.locator('.due').boundingBox()).y;
    expect(amountTop).toBeLessThan((await page.locator('.qr-panel').boundingBox()).y);
  });
}

// Split into parts so that workers share the load.
for (const part of [0, 1, 2]) {
  test(`every payment state is accessible and does not overflow on a phone, part ${part + 1}`, async ({ page, server }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    const checkout = await makeCheckout(server.app);
    await reveal(checkout);
    for (const state of STATES.filter((_, index) => index % 3 === part)) {
      await Payment.updateOne({ _id: checkout.payment._id }, { state });
      await page.goto(checkout.path);
      await expect(page.locator('[data-state]')).toHaveAttribute('data-state', state);
      await expectNoOverflow(page);
      await expectAccessible(page);
    }
  });
}

test('R05: after the time ends, a customer who did not pay can start again', async ({ page, server }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const checkout = await makeCheckout(server.app);
  await reveal(checkout);
  await Payment.updateOne({ _id: checkout.payment._id }, { expiresAt: new Date(0) });
  await page.goto(checkout.path);
  await page.getByRole('button', { name: 'I did not pay, start again' }).click();
  await expect(page.locator('[data-state]')).toHaveAttribute('data-state', 'cancelled');
  await expect(page.getByRole('link', { name: 'Return to the site to pay again' })).toHaveAttribute('href', checkout.body.returnUrl);
  await expect(page.getByRole('button', { name: 'Send proof' })).toBeVisible();
  await expectNoOverflow(page);
  await expectAccessible(page);
});

test('R14: the page shows how much time is left, and says when it is over', async ({ page, server }) => {
  const checkout = await makeCheckout(server.app);
  await Payment.updateOne({ _id: checkout.payment._id }, { expiresAt: new Date(Date.now() + 9.5 * 60_000) });
  await reveal(checkout);
  await page.clock.install();
  await page.goto(checkout.path);
  await expect(page.getByText('10 minutes left')).toBeVisible();
  await page.clock.fastForward(9 * 60_000);
  await expect(page.getByText('1 minute left')).toBeVisible();
  await page.clock.fastForward(60_000);
  await expect(page.getByText('Time is up. If you paid, send your proof.')).toBeVisible();
});

test('T34: the whole payment works with a keyboard only', async ({ page, server }) => {
  const checkout = await makeCheckout(server.app);
  await page.goto(checkout.path);
  const tabTo = async (locator) => {
    for (let count = 0; count < 25; count += 1) {
      await page.keyboard.press('Tab');
      if (await locator.evaluate((element) => element === document.activeElement)) {
        const outlined = await locator.evaluate((element) => {
          const visible = (node) => getComputedStyle(node).outlineStyle !== 'none';
          return visible(element) || visible(element.closest('.method') ?? element);
        });
        expect(outlined).toBe(true);
        return;
      }
    }
    throw new Error('Not reachable with Tab');
  };
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  await tabTo(page.getByRole('radio', { name: /MariBank/ }));
  await page.keyboard.press('Space');
  await tabTo(page.getByRole('button', { name: 'Continue' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Pay with MariBank' })).toBeVisible();
  await tabTo(page.getByLabel('Transaction reference'));
  await page.keyboard.type('REF 0012345');
  await tabTo(page.getByLabel('Receipt screenshot'));
  await page.getByLabel('Receipt screenshot').setInputFiles(png(await receipt()));
  await expect(page.getByText('receipt.png')).toBeVisible();
  await tabTo(page.getByRole('button', { name: 'Send proof' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'We have your proof' })).toBeVisible();
  await expect(page.getByText('not verified yet')).toBeVisible();
});

test('double-clicking send makes one request, and a dropped connection keeps the details', async ({ page, server }) => {
  const checkout = await makeCheckout(server.app);
  await reveal(checkout);
  await page.goto(checkout.path);
  await page.getByLabel('Transaction reference').fill('REF 0012345');
  await page.getByLabel('Receipt screenshot').setInputFiles(png(await receipt()));
  await page.route('**/proofs', (route) => route.abort());
  await page.getByRole('button', { name: 'Send proof' }).click();
  await expect(page.getByRole('alert')).toContainText('The connection dropped');
  await expect(page.getByLabel('Transaction reference')).toHaveValue('REF 0012345');
  await page.unroute('**/proofs');
  let posts = 0;
  page.on('request', (request) => {
    posts += request.method() === 'POST' ? 1 : 0;
  });
  await page.getByRole('button', { name: 'Send proof' }).dblclick();
  await expect(page.getByRole('heading', { name: 'We have your proof' })).toBeVisible();
  expect(posts).toBe(1);
});

test('form errors are announced, linked to the field and never submitted', async ({ page, server }) => {
  const checkout = await makeCheckout(server.app);
  await reveal(checkout);
  await page.goto(checkout.path);
  await page.getByRole('button', { name: 'Send proof' }).click();
  await expect(page.getByRole('alert')).toContainText('Enter the transaction reference');
  await expect(page.getByLabel('Transaction reference')).toBeFocused();
  await page.getByLabel('Transaction reference').fill('REF 0012345');
  await page.getByLabel('Receipt screenshot').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('nope') });
  await page.getByRole('button', { name: 'Send proof' }).click();
  await expect(page.getByRole('alert')).toContainText('Choose a JPEG, PNG or WebP image');
  await expect(page.getByLabel('Receipt screenshot')).toHaveAttribute('aria-invalid', 'true');
  await expectAccessible(page);
});

test('checkout works without JavaScript', async ({ browser, server }) => {
  const checkout = await makeCheckout(server.app);
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: server.url });
  const page = await context.newPage();
  await page.goto(checkout.path);
  await page.getByRole('radio', { name: /CIMB/ }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Transaction reference').fill('REF 0012345');
  await page.getByLabel('Receipt screenshot').setInputFiles(png(await receipt()));
  await page.getByRole('button', { name: 'Send proof' }).click();
  await expect(page.getByRole('heading', { name: 'We have your proof' })).toBeVisible();
  await context.close();
});

test('200% zoom of a 1280px window keeps everything readable', async ({ page, server }) => {
  await page.setViewportSize({ width: 640, height: 512 }); // the CSS viewport that 200% zoom produces
  const checkout = await makeCheckout(server.app, longOrder());
  await reveal(checkout);
  await page.goto(checkout.path);
  await expectNoOverflow(page);
  await expect(page.getByRole('button', { name: 'Send proof' })).toBeVisible();
});

test('the page loads nothing from other sites and logs no browser errors', async ({ page, server }) => {
  const problems = [];
  page.on('request', (request) => {
    if (!/^(data|blob):/.test(request.url()) && !request.url().startsWith(server.url)) {
      problems.push(request.url());
    }
  });
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  page.on('pageerror', (error) => problems.push(error.message));
  const checkout = await makeCheckout(server.app);
  await reveal(checkout);
  await page.goto(checkout.path);
  await page.getByLabel('Receipt screenshot').setInputFiles(png(await receipt()));
  await expect(page.locator('#preview img')).toHaveJSProperty('complete', true);
  expect(problems).toEqual([]);
  expect(await page.evaluate(() => document.fonts.check('16px "IBM Plex Sans"') && document.fonts.check('700 16px Manrope'))).toBe(true);
});

test('touch targets on a phone are at least 44px high', async ({ page, server }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const checkout = await makeCheckout(server.app);
  await reveal(checkout);
  await page.goto(checkout.path);
  const small = await page.locator('button:visible, .hp-button:visible, input:visible').evaluateAll((items) =>
    items.filter((item) => item.getBoundingClientRect().height < 44).map((item) => item.outerHTML.slice(0, 80)));
  expect(small).toEqual([]);
});
