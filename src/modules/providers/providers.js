import { config } from '../../config/index.js';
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

/** Methods offered for a payment, with unusable ones marked but not explained in private detail. */
export async function listMethods({ projectId, currency, amountMinor }) {
  const methods = await PaymentMethod.find({
    environment: config.environment,
    projectIds: projectId,
    currency,
  }).lean();
  const order = Object.keys(ADAPTERS);
  return methods
    .sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider))
    .map((method) => {
      const adapter = ADAPTERS[method.provider];
      const withinLimits = amountMinor >= method.minMinor && amountMinor <= method.maxMinor;
      return {
        ...method,
        kind: adapter.kind,
        instructions: adapter.instructions ?? [],
        available: method.enabled && withinLimits && adapter.eligibility({ method }).available,
      };
    });
}
