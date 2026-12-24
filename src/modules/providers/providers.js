import { config } from '../../config/index.js';
import { capacityOf, openReservation } from '../capacity/capacity.service.js';
import { PaymentMethod } from './method.model.js';

const manualBank = (name) => ({
  name,
  kind: 'manual_qr',
  eligibility: () => ({ available: true }),
  instructions: [
    'Scan the QR code with your bank or e-wallet app. On this phone, save the QR code and open it from the app.',
    'Enter the exact amount, then check that the payee name matches.',
    'Pay once, and take a screenshot of the receipt.',
  ],
});

/**
 * Provider adapters. Checkout code asks an adapter what is possible and never
 * branches on the provider name, so later providers need no checkout rewrite.
 */
export const ADAPTERS = Object.freeze({
  maribank: manualBank('MariBank'),
  cimb: manualBank('CIMB'),
  paypal: {
    name: 'PayPal',
    kind: 'redirect',
    // Fails closed: no merchant eligibility or sandbox credentials have been confirmed.
    eligibility: () => ({ available: false }),
  },
});

/**
 * Methods offered for a payment. Unusable ones are marked, without private reasons.
 * available: can be chosen now. usable: a QR that was already shown may still be paid.
 */
export async function listMethods({ _id: paymentId = null, projectId, currency, amountMinor }) {
  const methods = await PaymentMethod.find({
    environment: config.environment,
    projectIds: projectId,
    currency,
  }).lean();
  const order = Object.keys(ADAPTERS);
  methods.sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
  return Promise.all(
    methods.map(async (method) => {
      const adapter = ADAPTERS[method.provider];
      const withinLimits = amountMinor >= method.minMinor && amountMinor <= method.maxMinor;
      let usable = method.enabled && withinLimits && adapter.eligibility({ method }).available;
      let available = usable;
      if (usable && adapter.kind === 'manual_qr') {
        const { account, accepts } = await capacityOf(method.provider, { amountMinor });
        usable = !account.paused;
        // Room that this payment already holds stays valid when the bank is otherwise full.
        available = accepts || (usable && Boolean(paymentId && (await openReservation(paymentId, account._id))));
      }
      return { ...method, kind: adapter.kind, instructions: adapter.instructions ?? [], usable, available };
    }),
  );
}
