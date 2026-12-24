import { makeCheckout, makeUser, signIn, smallReceipt, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { recordTransaction } from '../../src/modules/capacity/capacity.service.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { submitProof } from '../../src/modules/evidence/proof.service.js';
import { OcrJob, OcrResult } from '../../src/modules/ocr/ocr.model.js';
import { checkMissing, linesOf, processNext } from '../../src/modules/ocr/ocr.service.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { ProofCheck } from '../../src/modules/validation/check.model.js';
import { CHECK_VERSION, checkProof } from '../../src/modules/validation/validation.service.js';

const context = useApp();
const ACTOR = { actorType: 'user', actorId: 'finance-test' };
let next = 0;
const newReference = () => `7700 ${String((next += 1)).padStart(4, '0')} 5512`;
beforeEach(() => OcrJob.collection.deleteMany({}));

const manila = (date) => new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const engineFor = (texts) => ({
  recognize: async () => {
    const bbox = { x0: 0, y0: 0, x1: 9, y1: 9 };
    return { text: texts.join('\n'), confidence: 95, lines: texts.map((text) => ({ text, confidence: 95, bbox, words: text.split(' ').map((word) => ({ text: word, confidence: 95, bbox })) })) };
  },
});

/** Send a proof whose receipt says what `change` returns, and let the worker read it. */
async function send({ typed, printed = typed, at = new Date(), provider = 'maribank', image, amount = 'PHP 1,099.00', extra = [], checkout = null } = {}) {
  const shop = checkout ?? (await makeCheckout(context.app));
  await selectMethod(await Payment.findById(shop.payment._id), (await PaymentMethod.findOne({ provider }))._id);
  const { attempt } = await submitProof(await Payment.findById(shop.payment._id), { buffer: image ?? (await smallReceipt()), reference: typed });
  const account = provider === 'maribank' ? '4321' : '8765';
  await processNext(engineFor(['Payment successful', amount, 'Paid to HelloPay Test Payee', `Account ****${account}`, ...(printed ? [`Reference No. ${printed}`] : []), `Date ${manila(at)}`, ...extra]));
  return { ...shop, proof: attempt };
}
const stored = (item) => ProofCheck.findOne({ proofId: item.proof._id }).lean();
const codes = (check) => check.findings.map((finding) => finding.code);
async function live(item) {
  const result = await OcrResult.findOne({ proofId: item.proof._id });
  return checkProof({ payment: await Payment.findById(item.payment._id), proof: item.proof, lines: linesOf(result) });
}
const stateOf = async (item) => (await Payment.findById(item.payment._id)).state;

test('a matching receipt waits for a person; differences go to closer review; nothing is verified', async () => {
  const good = await send({ typed: newReference() });
  assert.deepEqual(codes(await stored(good)), ['NO_CREDIT']);
  assert.equal(await stateOf(good), 'pending_manual_verification');
  const short = await send({ typed: newReference(), amount: 'PHP 99.00' });
  assert.equal((await stored(short)).risk, 'high');
  assert.equal(await stateOf(short), 'review_required');
  assert.equal(await Payment.countDocuments({ $or: [{ state: 'verified' }, { verifiedAt: { $ne: null } }] }), 0);
  const record = await stored(good);
  assert.equal(record.version, CHECK_VERSION);
  assert.doesNotMatch(JSON.stringify(record), /5512|Test Payee/, 'private values are not stored in the clear');
  await assert.rejects(ProofCheck.updateOne({ _id: record._id }, { risk: 'low' }), /append-only/);
});

test('T08: a reference reused in another project is flagged on both, whoever comes first', async () => {
  const reference = newReference();
  const first = await send({ typed: reference });
  const second = await send({ typed: reference.replaceAll(' ', '-'), at: new Date(Date.now() - 120_000) });
  assert.notDeepEqual(first.project._id, second.project._id);
  assert.ok(codes(await stored(second)).includes('REFERENCE_REUSED'));
  assert.equal(await stateOf(second), 'review_required');
  assert.ok(!codes(await stored(first)).includes('REFERENCE_REUSED'), 'the first record is history and stays');
  const now = await live(first);
  assert.ok(codes(now).includes('REFERENCE_REUSED'));
  assert.match(now.findings.find((finding) => finding.code === 'REFERENCE_REUSED').message, new RegExp(second.payment.publicId));
});

test('T08: typing another reference does not hide the one on the image', async () => {
  const reference = `IB${newReference().replaceAll(' ', '')}`;
  await send({ typed: reference });
  const second = await send({ typed: newReference(), printed: reference.replace('IB', '1B') }); // as OCR misreads it
  assert.ok(codes(await stored(second)).includes('REFERENCE_REUSED'));
  assert.ok(codes(await stored(second)).includes('REFERENCE_DIFFERENT'));
});

test('the same number at another bank is only a candidate', async () => {
  const reference = newReference();
  await send({ typed: reference, provider: 'maribank' });
  const other = await send({ typed: reference, provider: 'cimb', at: new Date(Date.now() - 120_000) });
  assert.ok(codes(await stored(other)).includes('REFERENCE_REUSED_OTHER_BANK'));
  assert.equal(await stateOf(other), 'pending_manual_verification');
});

test('T08: the same image on another payment is flagged', async () => {
  const image = await smallReceipt();
  await send({ typed: newReference(), image });
  const second = await send({ typed: newReference(), image });
  assert.ok(codes(await stored(second)).includes('IMAGE_REUSED'));
});

test('T09: two honest customers with the same amount and minute are not flagged when references differ', async () => {
  const at = new Date(Date.now() - 60_000);
  await send({ typed: newReference(), at });
  const honest = await send({ typed: newReference(), at });
  assert.deepEqual(codes(await stored(honest)), ['NO_CREDIT']);
  const unclear = await send({ typed: newReference(), printed: null, at });
  assert.ok(codes(await stored(unclear)).includes('DETAILS_REPEATED'));
  assert.equal(await stateOf(unclear), 'pending_manual_verification');
});

test('a corrected proof on the same payment does not count as reuse', async () => {
  const reference = newReference();
  const item = await send({ typed: reference, amount: 'PHP 9.00' });
  await Payment.updateOne({ _id: item.payment._id }, { state: 'correction_required' });
  const { attempt } = await submitProof(await Payment.findById(item.payment._id), { buffer: await smallReceipt(), reference });
  await processNext(engineFor(['Payment successful', 'PHP 1,099.00', 'Paid to HelloPay Test Payee', `Reference No. ${reference}`, `Date ${manila(new Date())}`]));
  assert.deepEqual(codes(await stored({ proof: attempt })), ['NO_CREDIT']);
});

test('VAL09: the answer follows the bank records, and a used credit is critical', async () => {
  const reference = newReference();
  const item = await send({ typed: reference });
  const entry = { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true };
  await recordTransaction('maribank', entry, ACTOR);
  assert.deepEqual(codes(await live(item)), ['CREDIT_UNCLEAR']);
  await recordTransaction('maribank', { ...entry, reference, classification: 'checkout', paymentId: item.payment.publicId }, ACTOR);
  assert.deepEqual(codes(await live(item)), ['CREDIT_MATCHED']);

  const second = await send({ typed: reference });
  const check = await stored(second);
  assert.equal(check.risk, 'critical');
  assert.equal(check.findings[0].code, 'CREDIT_ALREADY_USED');
  assert.equal(await stateOf(second), 'review_required');

  const { agent } = await signIn(context.app, await makeUser('payment_admin'));
  const page = await agent.get(`/admin/payments/${second.payment.publicId}`);
  assert.match(page.text, /Do not approve: bank credit already used/);
  assert.match(page.text, /They do not verify the payment/);
  const { agent: scoped } = await signIn(context.app, await makeUser('project_admin', second.project._id));
  const limited = await scoped.get(`/admin/payments/${second.payment.publicId}`);
  assert.doesNotMatch(limited.text, new RegExp(`already used|same reference|${item.payment.publicId}`), 'other projects stay hidden');
});

test('proofs read before the rules existed are checked once, without moving their payment', async () => {
  const item = await send({ typed: newReference(), amount: 'PHP 5.00' });
  await ProofCheck.collection.deleteMany({ proofId: item.proof._id });
  await Payment.updateOne({ _id: item.payment._id }, { state: 'pending_manual_verification' });
  assert.equal(await checkMissing(), 1);
  assert.equal(await checkMissing(), 0);
  assert.equal((await stored(item)).risk, 'high');
  assert.equal(await stateOf(item), 'pending_manual_verification');
});
