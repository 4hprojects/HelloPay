import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { submitProof } from '../../src/modules/evidence/proof.service.js';
import { processNext } from '../../src/modules/ocr/ocr.service.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { makeCheckout, smallReceipt } from './fixtures.js';

let next = 0;
export const newReference = () => `7700 ${String((next += 1)).padStart(4, '0')} 5512`;
const manila = (date) => new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

/** A stand-in for OCR that reads exactly these lines. */
export const engineFor = (texts) => ({
  recognize: async () => {
    const bbox = { x0: 0, y0: 0, x1: 9, y1: 9 };
    return { text: texts.join('\n'), confidence: 95, lines: texts.map((text) => ({ text, confidence: 95, bbox, words: text.split(' ').map((word) => ({ text: word, confidence: 95, bbox })) })) };
  },
});

/** Send a proof and let the worker read it. By default the receipt matches the payment. */
export async function sendProof(app, { typed = newReference(), printed = typed, at = new Date(), provider = 'maribank', image, amount = 'PHP 1,099.00', checkout = null } = {}) {
  const shop = checkout ?? (await makeCheckout(app));
  const current = await Payment.findById(shop.payment._id);
  if (current.state === 'awaiting_payment') {
    await selectMethod(current, (await PaymentMethod.findOne({ provider }))._id);
  }
  const { attempt } = await submitProof(await Payment.findById(shop.payment._id), { buffer: image ?? (await smallReceipt()), reference: typed });
  const account = provider === 'maribank' ? '4321' : '8765';
  await processNext(engineFor(['Payment successful', amount, 'Paid to HelloPay Test Payee', `Account ****${account}`, ...(printed ? [`Reference No. ${printed}`] : []), `Date ${manila(at)}`]));
  return { ...shop, proof: attempt, reference: typed };
}
