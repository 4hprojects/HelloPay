import { expect, expectAccessible, expectNoOverflow, test as base } from './harness.js';
import { attemptDelivery, claimDelivery, configureWebhook } from '../../src/modules/webhooks/webhook.service.js';
import { createViaApi, makeCheckout, makeUser, PASSWORD } from '../helpers/fixtures.js';
import { grantRole } from '../../src/modules/auth/auth.service.js';
import { ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { reconcile, recordTransaction } from '../../src/modules/capacity/capacity.service.js';
import { nextPeriodStart, periodKeyOf, periodStart } from '../../src/modules/capacity/period.js';
import { closeMonth } from '../../src/modules/reports/month.service.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { submitProof } from '../../src/modules/evidence/proof.service.js';
import { processNext } from '../../src/modules/ocr/ocr.service.js';
import { createEngine } from '../../src/modules/ocr/engine.js';
import { receiptFile } from '../helpers/receipts.js';
import { approvePayment } from '../../src/modules/review/review.service.js';
import { holdAfterRestore } from '../../src/modules/monitoring/hold.js';
import { runMonitor } from '../../src/modules/monitoring/monitor.service.js';
import { EmailMessage } from '../../src/modules/email/email.model.js';
import { sendNextEmail } from '../../src/modules/email/email.service.js';
import { createMockProvider } from '../../src/modules/email/mock-provider.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { totpCode } from '../../src/modules/auth/totp.js';

async function signIn(page, roles, onSetup = () => {}) {
  const [first, ...others] = [roles].flat();
  const user = await makeUser(first);
  for (const role of others) {
    await grantRole(user.email, role);
  }
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.locator('#mfa-secret').textContent()).replaceAll(' ', '');
  await onSetup();
  await page.getByLabel('6-digit code').fill(totpCode(secret));
  await page.getByRole('button', { name: 'Turn on and sign in' }).click();
  await expect(page.locator('.codes li')).toHaveCount(10);
  await page.getByRole('link', { name: 'I have saved them' }).click();
}

// One real sign-in per worker; each page check then runs as its own test.
const test = base.extend({
  admin: [
    async ({ browser, server }, use) => {
      const { payment } = await makeCheckout(server.app);
      const method = await PaymentMethod.findOne({ provider: 'maribank' });
      await selectMethod(payment, method._id);
      const base = { direction: 'in', receiptAt: new Date(Date.now() - 60_000), note: '' };
      const actor = { actorType: 'user', actorId: 'test' };
      await recordTransaction('maribank', { ...base, amountMinor: 50_000, reference: 'EXT 0001', classification: 'external' }, actor);
      await recordTransaction('maribank', { ...base, amountMinor: 75_000, reference: 'UNK 0002', classification: 'unknown' }, actor);
      const reviewed = await makeCheckout(server.app);
      // One update of each kind: delivered, given up, and waiting for another try.
      await configureWebhook(reviewed.project._id, { url: 'http://localhost:4200/hellopay/events', reason: 'Fictional receiver' }, actor);
      for (const status of [200, 404, 503]) {
        await createViaApi(server.app, reviewed.key);
        await attemptDelivery(await claimDelivery(), { post: async () => status });
      }
      const waiting = await selectMethod(reviewed.payment, method._id);
      await submitProof(waiting, { buffer: await receiptFile('wallet-light.png'), reference: '0012 3456 78901' });
      const settled = await makeCheckout(server.app);
      await submitProof(await selectMethod(settled.payment, method._id), { buffer: await receiptFile('wallet-light-second.png'), reference: '0012 9917 40026' });
      const engine = createEngine();
      await processNext(engine);
      await processNext(engine);
      await engine.stop();
      const credits = [];
      for (const reference of ['0012 3456 78901', '0012 9917 40026']) {
        credits.push(await recordTransaction('maribank', { ...base, receiptAt: new Date(), amountMinor: 109_900, reference, classification: 'unknown' }, actor));
      }
      const { version } = await Payment.findById(settled.payment._id);
      await approvePayment({ paymentId: settled.payment._id, version, creditId: credits[1]._id, reason: 'Fictional receipt has a fixed date', codeConfirmed: true }, actor);
      await sendNextEmail(createMockProvider());
      const sent = await EmailMessage.findOne();
      // A second row in the state that offers another try.
      const copy = sent.toObject();
      delete copy._id;
      const failed = await EmailMessage.create({ ...copy, eventId: 'fictional', state: 'failed', errorCode: 'OUTCOME_UNKNOWN' });
      await runMonitor(new Date(), { force: true });
      const person = await makeUser('support', reviewed.project._id);
      // A closed month that was corrected later.
      const lastMonth = periodKeyOf(new Date(periodStart(periodKeyOf(new Date())) - 1));
      const old = { ...base, receiptAt: periodStart(lastMonth), reference: '', classification: 'external', confirmedDistinct: true };
      const monthEnd = { coveredThrough: new Date(nextPeriodStart(lastMonth) - 1) };
      await recordTransaction('cimb', { ...old, amountMinor: 1_250_000 }, actor);
      for (const provider of ['maribank', 'cimb']) {
        await ReceivingAccount.updateOne({ provider }, { reconciledThrough: periodStart(lastMonth), needsCheck: false });
        await reconcile(provider, { ...monthEnd, statementGrossMinor: provider === 'cimb' ? 1_250_000 : 0 }, actor);
      }
      await closeMonth(lastMonth, {}, actor);
      await recordTransaction('cimb', { ...old, amountMinor: 40_000 }, actor);
      const context = await browser.newContext({ baseURL: server.url });
      await signIn(await context.newPage(), ['super_admin', 'finance_admin', 'payment_admin']);
      await use({ context, paths: { month: `/admin/reports/months/${lastMonth}`, person: `/admin/staff/${person._id}`, email: `/admin/emails/${failed._id}`, 'email-preview': `/admin/emails/${sent._id}/preview`, project: `/admin/projects/${reviewed.project._id}`, payment: `/admin/payments/${reviewed.payment.publicId}`, verified: `/admin/payments/${settled.payment.publicId}`, remove: `/admin/limits/maribank/transactions/${credits[0]._id}/remove` } });
      await context.close();
    },
    // Setup reads two receipts and signs in, so it gets its own limit; each page check keeps 30 seconds.
    { scope: 'worker', timeout: 120_000 },
  ],
});

const PATHS = ['/admin', '/admin/reports/months', 'month', '/admin/payments', 'payment', 'verified', 'remove', '/admin/review', '/admin/limits', '/admin/limits/maribank', '/admin/limits/maribank/settings', '/admin/methods', '/admin/methods/cimb', '/admin/projects', '/admin/projects/new', 'project', '/admin/updates', '/admin/emails', 'email', 'email-preview', '/admin/reports', '/admin/health', '/admin/staff', 'person', '/admin/account', '/admin/audit', '/admin/confirm'];
for (const width of [320, 768, 1440]) {
  for (const path of PATHS) {
    test(`admin page ${path} at ${width}px`, async ({ admin }) => {
      let page = await admin.context.newPage();
      await page.setViewportSize({ width, height: 900 });
      const response = await page.goto(admin.paths[path] ?? path);
      expect(response.status()).toBe(200);
      if (path === 'email-preview') {
        const html = await response.text(); // the real page blocks all scripts, including the checker
        await page.close();
        page = await admin.context.newPage();
        await page.setViewportSize({ width, height: 900 });
        await page.setContent(html);
      }
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      if (path === 'payment') {
        await expect(page.getByText('0012 3456 78901')).toHaveCount(4); // typed, found by the checks, in the text read, and on the bank credit
        await expect(page.getByRole('button', { name: 'Approve payment' })).toBeVisible();
        await expect(page.getByText('They do not verify the payment')).toBeVisible();
        expect(await page.locator('.proof img').evaluate((image) => image.naturalWidth)).toBe(1080);
      }
      await expectNoOverflow(page);
      await expectAccessible(page);
      if (process.env.CAPTURE && width === 1440 && ['/admin/payments', '/admin/methods', '/admin/limits/maribank', 'project', 'payment', 'verified', '/admin/review', '/admin/updates', '/admin/emails', 'email-preview', '/admin/reports', '/admin/health', '/admin/staff', 'person', '/admin/account', '/admin/audit', '/admin/limits/maribank/settings', '/admin/reports/months', 'month'].includes(path)) {
        await page.screenshot({ path: `docs/screenshots/admin-${path === 'person' ? 'staff-person' : path === 'month' ? 'month-closed' : path.split('/').at(-1)}.png`, fullPage: true });
      }
      await page.close();
    });
  }
}

test('sign-in and setup pages are accessible, and the menu shows only what the role allows', async ({ page }) => {
  await page.goto('/admin/login');
  await expectAccessible(page);
  await signIn(page, 'payment_admin', () => expectAccessible(page));
  await expect(page.getByRole('navigation', { name: 'Admin' }).getByRole('link')).toHaveText(['Overview', 'Payments', 'Verification queue', 'Bank limits', 'Project updates', 'Emails', 'Reports', 'System health']);
});

test('a restored copy explains what to do before sending goes on', async ({ page }) => {
  await signIn(page, 'super_admin');
  await holdAfterRestore('Restored from a backup');
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/admin/health');
  await expect(page.getByRole('heading', { name: 'This is a restored copy' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn sending on' })).toBeVisible();
  await expectNoOverflow(page);
  await expectAccessible(page);
});
