// Capture review screenshots with fictional data: npm run screenshots
import { test } from './harness.js';
import { makeCheckout } from '../helpers/fixtures.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';

test.skip(!process.env.CAPTURE, 'Runs only when capturing screenshots');

const VIEWS = ['method', 'awaiting_payment', 'proof_submitted', 'correction_required', 'verified', 'rejected', 'expired', 'unavailable'];
for (const [device, width] of [['mobile', 375], ['desktop', 1280]]) {
  for (const view of VIEWS) {
    test(`${device} ${view}`, async ({ page, server }) => {
      await page.setViewportSize({ width, height: 800 });
      const { payment, project, path } = await makeCheckout(server.app, { orderId: 'HR-2027-0042', description: 'Finisher bundle: shirt and medal' });
      if (view === 'unavailable') {
        await PaymentMethod.updateMany({}, { $pull: { projectIds: project._id } });
      } else if (view !== 'method') {
        const { _id } = await PaymentMethod.findOne({ provider: 'maribank' });
        await Payment.updateOne({ _id: payment._id }, { state: view, methodId: _id, qrShownAt: new Date(), expiresAt: new Date(Date.now() + 30 * 60_000) });
      }
      await page.goto(path);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `docs/screenshots/${device}-${view}.png`, fullPage: true });
    });
  }
}
