import { createViaApi, makeCheckout, makeUser, paymentBody, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import request from 'supertest';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { grantRole } from '../../src/modules/auth/auth.service.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';
import { User } from '../../src/modules/auth/user.model.js';
import { BankTransaction, BankUsagePeriod, CheckoutReservation, ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { capacityOf, countersMatch, reconcile, recordTransaction, voidTransaction } from '../../src/modules/capacity/capacity.service.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { OcrJob } from '../../src/modules/ocr/ocr.model.js';
import { TransactionAllocation } from '../../src/modules/payments/allocation.model.js';
import { Payment, PaymentEvent } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { Refund } from '../../src/modules/review/refund.model.js';
import { approvePayment, cancelRefund, closeDispute, confirmRefund, findCreditsFor, findTransfersFor, openDispute, rejectPayment, reopenPayment, requestCorrection, requestRefund, reversePayment } from '../../src/modules/review/review.service.js';
import { EmailMessage } from '../../src/modules/email/email.model.js';
import { sendProof } from '../helpers/proofs.js';

const context = useApp();
const FINANCE = { actorType: 'user', actorId: 'finance-test' };
const REVIEWER = { actorType: 'user', actorId: 'reviewer-test' };
const WHY = 'Checked in the bank app by hand';
const send = (options) => sendProof(context.app, options);
const reload = (item) => Payment.findById(item.payment._id);
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
const record = (extra = {}, provider = 'maribank') =>
  recordTransaction(provider, { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true, ...extra }, FINANCE);
const input = async (item, extra = {}) => ({ paymentId: item.payment._id, version: (await reload(item)).version, ...extra });
const approve = async (item, credit, extra = {}) => approvePayment(await input(item, { creditId: credit?._id, ...extra }), REVIEWER);
const gross = async () => (await capacityOf('maribank')).period.grossMinor;

beforeEach(() => OcrJob.collection.deleteMany({}));
// Counters must equal the records after every test. Then empty the banks, past the append-only guard on purpose.
afterEach(async () => {
  for (const { accountId, periodKey } of await BankUsagePeriod.find({ closed: false })) {
    assert.ok(await countersMatch(accountId, periodKey), `counters drifted in ${periodKey}`);
  }
  const verified = await Payment.find({ verifiedAt: { $ne: null } });
  for (const payment of verified) {
    const allocation = await TransactionAllocation.findOne({ paymentId: payment._id });
    assert.equal(allocation?.allocatedMinor, payment.amountMinor, 'verified without exact bank money');
  }
  for (const model of [ReceivingAccount, BankUsagePeriod, CheckoutReservation, BankTransaction, TransactionAllocation, Refund]) {
    await model.collection.deleteMany({});
  }
  await Payment.collection.updateMany({}, { $set: { verifiedAt: null, holdsOrder: false } });
});

test('approval needs an exact, free bank credit, and stores everything together', async () => {
  const item = await send();
  await assert.rejects(approve(item, null), { code: 'CREDIT_REQUIRED' });
  const wrongAmount = await record({ amountMinor: 109_800 });
  const external = await record({ classification: 'external' });
  const otherBank = await record({}, 'cimb');
  const out = await record({ direction: 'out' });
  assert.deepEqual((await findCreditsFor(await reload(item))).candidates, []);
  await assert.rejects(approve(item, wrongAmount), { code: 'AMOUNT_MISMATCH' });
  await assert.rejects(approve(item, external), { code: 'CREDIT_UNAVAILABLE' });
  await assert.rejects(approve(item, otherBank), { code: 'PAYMENT_NOT_FOUND' });
  await assert.rejects(approve(item, out), { code: 'CREDIT_UNAVAILABLE' });
  assert.equal((await BankTransaction.findById(wrongAmount._id)).classification, 'unknown', 'a refused approval leaves nothing behind');

  const credit = await record({ reference: item.reference });
  const before = await gross();
  const verified = await approve(item, credit);
  assert.equal(verified.state, 'verified');
  assert.ok(verified.verifiedAt);
  assert.equal(await gross(), before, 'the credit was already counted');
  assert.equal((await capacityOf('maribank')).period.pendingMinor, 0);
  const audit = await AuditLog.findOne({ action: 'payment.approve', entityId: item.payment.publicId });
  assert.deepEqual([audit.after.bankTransactionId, audit.after.sameperson], [String(credit._id), false]);
  assert.equal((await PaymentEvent.findOne({ paymentId: item.payment._id, toState: 'verified' })).actorId, 'reviewer-test');
  assert.match((await request(context.app).get(item.path)).text, /Payment verified/);
  await assert.rejects(approve(item, credit), { code: 'INVALID_STATE' });
});

test('T10: parallel approvals with one credit verify exactly one payment', async () => {
  const items = [await send(), await send(), await send()];
  const credit = await record();
  const results = await Promise.allSettled([...items, items[0], items[1]].map((item) => approve(item, credit)));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await TransactionAllocation.countDocuments({ bankTransactionId: credit._id }), 1);
  const states = await Promise.all(items.map(async (item) => (await reload(item)).state));
  assert.deepEqual(states.sort(), ['pending_manual_verification', 'pending_manual_verification', 'verified']);
});

test('a decision made on an old view is refused', async () => {
  const item = await send();
  const credit = await record();
  const old = await input(item, { creditId: credit._id });
  await requestCorrection(await input(item, { reason: 'Show the whole receipt' }), REVIEWER);
  await assert.rejects(approvePayment(old, REVIEWER), { code: 'VERSION_CONFLICT' });
});

test('differences need a reason and a new code; a credit used elsewhere blocks approval', async () => {
  const item = await send({ amount: 'PHP 99.00' });
  const credit = await record();
  await assert.rejects(approve(item, credit), { code: 'REASON_REQUIRED' });
  await assert.rejects(approve(item, credit, { reason: 'ok' }), { code: 'REASON_REQUIRED' });
  await assert.rejects(approve(item, credit, { reason: WHY }), { code: 'CODE_REQUIRED' });
  assert.equal((await approve(item, credit, { reason: WHY, codeConfirmed: true })).state, 'verified');

  const first = await send();
  await approve(first, await record({ reference: first.reference }));
  const copy = await send({ typed: first.reference });
  await assert.rejects(approve(copy, await record(), { reason: WHY, codeConfirmed: true }), { code: 'CREDIT_ALREADY_USED' });
});

test('T31: money of another amount never verifies, and matched money cannot be rejected away', async () => {
  const item = await send();
  const short = await record({ amountMinor: 100_000 });
  await assert.rejects(approve(item, short, { reason: WHY, codeConfirmed: true }), { code: 'AMOUNT_MISMATCH' });
  const paid = await send();
  await record({ classification: 'checkout', paymentId: paid.payment.publicId });
  await assert.rejects(rejectPayment(await input(paid, { reason: WHY }), REVIEWER), { code: 'MONEY_RECEIVED' });
  const { matched } = await findCreditsFor(await reload(paid));
  await assert.rejects(approve(paid, await record()), { code: 'CREDIT_REQUIRED' }, 'only the matched credit counts');
  assert.equal((await approve(paid, matched)).state, 'verified');
});

test('correction: the customer sees the message, sends again, and can then be approved', async () => {
  const item = await send({ printed: null });
  await assert.rejects(requestCorrection(await input(item, { reason: 'short' }), REVIEWER), { code: 'REASON_REQUIRED' });
  await requestCorrection(await input(item, { reason: 'Show the <b>reference</b> number' }), REVIEWER);
  const page = await request(context.app).get(item.path);
  assert.match(page.text, /Show the &lt;b&gt;reference&lt;\/b&gt; number/);
  await send({ checkout: item });
  assert.equal((await approve(item, await record())).state, 'verified');
  const worn = await send();
  await Payment.updateOne({ _id: worn.payment._id }, { proofAttempts: 5 });
  await assert.rejects(requestCorrection(await input(worn, { reason: WHY }), REVIEWER), { code: 'NO_ATTEMPTS_LEFT' });
});

test('rejection: room and order are freed only by the next matching bank check', async () => {
  const item = await send();
  await rejectPayment(await input(item, { reason: 'No money arrived for this receipt' }), REVIEWER);
  assert.match((await request(context.app).get(item.path)).text, /No money arrived for this receipt/);
  const again = () => createViaApi(context.app, item.key, { ...item.body });
  assert.equal((await again()).status, 409);
  assert.equal((await capacityOf('maribank')).period.pendingMinor, 109_900);
  await CheckoutReservation.collection.updateMany({}, { $set: { expiresAt: minutesAgo(1) } });
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 0 }, FINANCE);
  assert.equal((await capacityOf('maribank')).period.pendingMinor, 0);
  assert.equal((await again()).status, 201);
});

test('T15: money for a closed checkout without proof is reopened and approved with extra care', async () => {
  const checkout = await makeCheckout(context.app);
  await selectMethod(checkout.payment, (await PaymentMethod.findOne({ provider: 'maribank' }))._id);
  await Payment.collection.updateOne({ _id: checkout.payment._id }, { $set: { state: 'expired' } });
  const credit = await record({ classification: 'checkout', paymentId: checkout.payment.publicId });
  await reopenPayment(await input(checkout, { reason: WHY }), REVIEWER);
  await assert.rejects(approve(checkout, credit), { code: 'REASON_REQUIRED' });
  assert.equal((await approve(checkout, credit, { reason: WHY, codeConfirmed: true })).state, 'verified');
});

test('a second paid checkout for the same order is pointed out before approval', async () => {
  const item = await send();
  await Payment.collection.updateOne({ _id: item.payment._id }, { $set: { holdsOrder: false } });
  const other = await createViaApi(context.app, item.key, paymentBody({ orderId: item.body.orderId }));
  assert.equal(other.status, 201);
  const credit = await record();
  await assert.rejects(approve(item, credit), { code: 'REASON_REQUIRED' });
  const verified = await approve(item, credit, { reason: WHY, codeConfirmed: true });
  assert.equal(verified.holdsOrder, false, 'the newer checkout keeps the order');
});

async function verifiedPayment() {
  const item = await send();
  await approve(item, await record({ reference: item.reference }));
  return item;
}
const askRefund = async (item, amountMinor, extra = {}) =>
  requestRefund(await input(item, { amountMinor, destination: 'GCash 9876', reason: 'Order was cancelled', codeConfirmed: true, ...extra }), FINANCE);

test('T14: refunds stay within the verified amount, need a real transfer, and leave gross unchanged', async () => {
  const item = await verifiedPayment();
  const before = await gross();
  await assert.rejects(askRefund(item, 109_901), { code: 'REFUND_TOO_LARGE' });
  await assert.rejects(askRefund(item, 0), { code: 'REFUND_TOO_LARGE' });
  await assert.rejects(askRefund(item, 100, { codeConfirmed: false }), { code: 'CODE_REQUIRED' });
  for (const destination of ['', '0917 123 4567', '1234567890']) {
    await assert.rejects(askRefund(item, 100, { destination }), { code: 'DESTINATION_INVALID' });
  }
  const refund = await askRefund(item, 40_000);
  assert.equal((await reload(item)).state, 'refund_pending');
  await assert.rejects(askRefund(item, 100), { code: 'INVALID_STATE' });

  const sent = async (transfer) => confirmRefund(await input(item, { refundId: refund._id, transferId: transfer?._id }), FINANCE);
  await assert.rejects(sent(null), { code: 'TRANSFER_REQUIRED' });
  await assert.rejects(sent(await record({ direction: 'out', amountMinor: 40_100 })), { code: 'TRANSFER_MISMATCH' });
  await assert.rejects(sent(await record({ direction: 'out', amountMinor: 40_000, receiptAt: minutesAgo(30) })), { code: 'TRANSFER_MISMATCH' });
  await assert.rejects(sent(await record({ amountMinor: 40_000 })), { code: 'TRANSFER_MISMATCH' });
  const transfer = await record({ direction: 'out', amountMinor: 40_000 });
  assert.equal((await findTransfersFor(refund)).length, 1);
  assert.equal((await sent(transfer)).state, 'partially_refunded');
  await assert.rejects(voidTransaction('maribank', transfer._id, { reason: WHY, codeConfirmed: true }, FINANCE), { code: 'ENTRY_IN_USE' });

  await assert.rejects(askRefund(item, 69_901), { code: 'REFUND_TOO_LARGE' });
  const rest = await askRefund(item, 69_900);
  await assert.rejects(confirmRefund(await input(item, { refundId: rest._id, transferId: transfer._id }), FINANCE), { code: /TRANSFER_/ });
  const last = await record({ direction: 'out', amountMinor: 69_900 });
  const done = await confirmRefund(await input(item, { refundId: rest._id, transferId: last._id }), FINANCE);
  assert.deepEqual([done.state, done.holdsOrder], ['refunded', false]);
  assert.equal(await gross(), before + 40_000, 'only the extra test credit was added; refunds freed nothing');
});

test('one transfer cannot close two refunds, and parallel requests open one', async () => {
  const [first, second] = [await verifiedPayment(), await verifiedPayment()];
  const refunds = [await askRefund(first, 5000), await askRefund(second, 5000)];
  const transfer = await record({ direction: 'out', amountMinor: 5000 });
  const results = await Promise.allSettled([[first, refunds[0]], [second, refunds[1]]].map(async ([item, refund]) =>
    confirmRefund(await input(item, { refundId: refund._id, transferId: transfer._id }), FINANCE)));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const third = await verifiedPayment();
  const parallel = await Promise.allSettled([1, 2, 3].map(() => askRefund(third, 60_000)));
  assert.equal(parallel.filter((result) => result.status === 'fulfilled').length, 1);
  const open = await Refund.findOne({ paymentId: third.payment._id });
  const cancelled = await cancelRefund(await input(third, { refundId: open._id, reason: 'Customer keeps the order' }), FINANCE);
  assert.equal(cancelled.state, 'verified');
  await askRefund(third, 109_900);
});

test('a mistyped entry is removed with its history, and the bank closes until it is checked again', async () => {
  const item = await send();
  const wrong = await record({ amountMinor: 1_099_000, reference: 'BANK 77' });
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 1_099_000 }, FINANCE);
  await assert.rejects(voidTransaction('maribank', wrong._id, { reason: WHY }, FINANCE), { code: 'CODE_REQUIRED' });
  await assert.rejects(voidTransaction('maribank', wrong._id, { reason: 'typo', codeConfirmed: true }, FINANCE), { code: 'REASON_REQUIRED' });
  await voidTransaction('maribank', wrong._id, { reason: 'Typed one zero too many', codeConfirmed: true }, FINANCE);
  assert.equal(await gross(), 0);
  const kept = await BankTransaction.findById(wrong._id);
  assert.deepEqual([kept.amountMinor, kept.voidReason, kept.voidedBy], [1_099_000, 'Typed one zero too many', 'finance-test']);
  assert.equal((await capacityOf('maribank')).accepts, false);
  await assert.rejects(voidTransaction('maribank', wrong._id, { reason: WHY, codeConfirmed: true }, FINANCE), { code: 'ALREADY_REMOVED' });

  const right = await record({ reference: 'BANK 77' });
  await assert.rejects(reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 1_099_000 }, FINANCE), { code: 'TOTAL_MISMATCH' });
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 109_900 }, FINANCE);
  assert.equal((await capacityOf('maribank')).accepts, true);
  await approve(item, right);
  await assert.rejects(voidTransaction('maribank', right._id, { reason: WHY, codeConfirmed: true }, FINANCE), { code: 'ENTRY_IN_USE' });
});

test('removing an entry that was matched to a payment makes that payment open again', async () => {
  const item = await send();
  const credit = await record({ classification: 'checkout', paymentId: item.payment.publicId });
  assert.equal((await capacityOf('maribank')).period.pendingMinor, 0);
  await voidTransaction('maribank', credit._id, { reason: 'Matched to the wrong payment', codeConfirmed: true }, FINANCE);
  const { period } = await capacityOf('maribank');
  assert.deepEqual([period.grossMinor, period.pendingMinor], [0, 109_900]);
  await assert.rejects(approve(item, credit), { code: 'CREDIT_UNAVAILABLE' });
  assert.equal((await approve(item, await record())).state, 'verified');
});

test('approving and removing the same entry at once never leaves a payment without money', async () => {
  const items = [await send(), await send(), await send(), await send()]; // first: a removal closes the bank to new checkouts
  for (const [round, item] of items.entries()) {
    const credit = await record(round % 2 ? { classification: 'checkout', paymentId: item.payment.publicId } : {});
    const [approved, removed] = await Promise.allSettled([approve(item, credit), voidTransaction('maribank', credit._id, { reason: WHY, codeConfirmed: true }, FINANCE)]);
    assert.notEqual(approved.status, removed.status, 'exactly one wins');
    assert.equal(Boolean((await BankTransaction.findById(credit._id)).voidedAt), removed.status === 'fulfilled');
  }
});

test('admin pages: queue, approval, refund and removal with real codes', async () => {
  const user = await makeUser('payment_admin');
  const { agent, secret } = await signIn(context.app, user);
  // Codes work once per 30 seconds, so let the test use the current one again.
  const freshCode = async () => {
    await User.collection.updateOne({ _id: user._id }, { $set: { 'mfa.lastStep': 0 } });
    return totpCode(secret, currentStep());
  };
  const item = await send({ amount: 'PHP 99.00' });
  const page = `/admin/payments/${item.payment.publicId}`;
  const queue = await agent.get('/admin/review');
  assert.match(queue.text, new RegExp(`${item.payment.publicId}[\\s\\S]*Differences[\\s\\S]*Not recorded`));
  assert.match((await agent.get('/admin')).text, /waits? for a decision/);
  assert.match((await agent.get(page)).text, /No free bank credit of exactly PHP 1,099\.00/);

  const credit = await record({ reference: 'PAGE 1' });
  const version = async () => (await reload(item)).version;
  const fields = async (extra = {}) => ({ version: await version(), credit: String(credit._id), reason: WHY, ...extra });
  assert.match((await agent.get(page)).text, /reference PAGE 1/);
  const noCode = await postForm(agent, page, `${page}/approve`, await fields());
  assert.equal(noCode.status, 422);
  assert.match(noCode.text, /Enter a new code/);
  assert.match(noCode.text, new RegExp(WHY), 'typed text is kept');
  assert.equal((await postForm(agent, page, `${page}/approve`, await fields({ code: '000000' }))).status, 422);
  const code = await freshCode();
  assert.equal((await postForm(agent, page, `${page}/approve`, await fields({ code, credit: { $ne: null } }))).status, 422);
  assert.equal((await postForm(agent, page, `${page}/approve`, await fields({ code }))).status, 422, 'a used code is refused');
  assert.equal((await postForm(agent, page, `${page}/approve`, await fields({ code: await freshCode() }))).status, 303);
  assert.equal((await reload(item)).state, 'verified');

  // Payment Admins decide; only Finance Admins refund or remove entries.
  const refund = async (extra = {}) => ({ version: await version(), amount: '1,099.00', destination: 'GCash 9876', reason: 'Order was cancelled', ...extra });
  const remove = `/admin/limits/maribank/transactions/${credit._id}/remove`;
  assert.equal((await postForm(agent, page, `${page}/refunds`, await refund({ code: await freshCode() }))).status, 403);
  assert.equal((await agent.get(remove)).status, 403);
  await grantRole(user.email, 'finance_admin');
  assert.equal((await agent.get(remove)).status, 200);
  const inUse = await postForm(agent, remove, remove, { reason: WHY, code: await freshCode() });
  assert.match(inUse.text, /stands on this entry/);
  assert.equal((await postForm(agent, page, `${page}/refunds`, await refund({ code: await freshCode() }))).status, 303);
  const open = await Refund.findOne({ paymentId: item.payment._id });
  const transfer = await record({ direction: 'out' });
  assert.match((await agent.get(page)).text, /Which transfer sent it/);
  assert.equal((await postForm(agent, page, `${page}/refunds/${open._id}/sent`, { version: await version(), transfer: String(transfer._id) })).status, 303);
  assert.equal((await reload(item)).state, 'refunded');
});

test('T29: other roles cannot decide, and see no reasons or credits', async () => {
  const item = await send();
  await record({ reference: 'HIDDEN 1' });
  const page = `/admin/payments/${item.payment.publicId}`;
  for (const role of ['super_admin', 'finance_admin', 'project_admin', 'support']) {
    const { agent } = await signIn(context.app, await makeUser(role, ['project_admin', 'support'].includes(role) ? item.project._id : null));
    const shown = await agent.get(page);
    assert.doesNotMatch(shown.text, /Approve payment/);
    if (['project_admin', 'support'].includes(role)) {
      assert.doesNotMatch(shown.text, /HIDDEN 1|Receipt text read/);
      assert.equal((await agent.get('/admin/review')).status, 403);
    }
    for (const action of ['approve', 'correct', 'reject', 'reopen']) {
      assert.equal((await postForm(agent, page, `${page}/${action}`, { version: 3, reason: WHY })).status, 403);
    }
    if (role !== 'finance_admin') {
      assert.equal((await postForm(agent, page, `${page}/refunds`, { version: 3 })).status, 403);
    }
  }
  assert.equal((await reload(item)).state, 'pending_manual_verification');
});

test('T32: a dispute stops refunds, and ends in the state the money shows', async () => {
  const item = await verifiedPayment();
  const extra = { reason: 'Customer says the bank account was stolen', codeConfirmed: true };
  await assert.rejects(openDispute(await input(item, { ...extra, codeConfirmed: false }), FINANCE), { code: 'CODE_REQUIRED' });
  await assert.rejects(openDispute(await input(item, { ...extra, reason: 'no' }), FINANCE), { code: 'REASON_REQUIRED' });
  assert.equal((await openDispute(await input(item, extra), FINANCE)).state, 'disputed');
  await assert.rejects(askRefund(item, 100), { code: 'INVALID_STATE' });
  const mails = await EmailMessage.countDocuments({ paymentId: item.payment._id });
  assert.equal((await closeDispute(await input(item, extra), FINANCE)).state, 'verified');
  assert.equal(await EmailMessage.countDocuments({ paymentId: item.payment._id }), mails, 'the customer is not told "verified" twice');

  const refund = await askRefund(item, 9_900);
  await confirmRefund(await input(item, { refundId: refund._id, transferId: (await record({ direction: 'out', amountMinor: 9_900 }))._id }), FINANCE);
  await openDispute(await input(item, extra), FINANCE);
  assert.equal((await closeDispute(await input(item, extra), FINANCE)).state, 'partially_refunded');
});

test('T32: a reversal needs the money leaving the same bank, tells everyone, and keeps the history', async () => {
  const item = await verifiedPayment();
  const before = await gross();
  const extra = { reason: 'Bank reversed the transfer after a claim', codeConfirmed: true };
  const reverse = async (entry, more = {}) => reversePayment(await input(item, { ...extra, transferId: entry?._id, ...more }), FINANCE);
  await assert.rejects(reverse(null), { code: 'TRANSFER_REQUIRED' });
  await assert.rejects(reverse(await record({ direction: 'out', amountMinor: 109_800 })), { code: 'TRANSFER_MISMATCH' });
  await assert.rejects(reverse(await record({ direction: 'out' }, 'cimb')), { code: 'TRANSFER_MISMATCH' });
  await assert.rejects(reverse(await record({ direction: 'out', receiptAt: minutesAgo(30) })), { code: 'TRANSFER_MISMATCH' });
  const entry = await record({ direction: 'out' });
  await assert.rejects(reverse(entry, { codeConfirmed: false }), { code: 'CODE_REQUIRED' });
  await openDispute(await input(item, extra), FINANCE);

  const results = await Promise.allSettled([reverse(entry), reverse(entry)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const reversed = await reload(item);
  assert.deepEqual([reversed.state, reversed.holdsOrder], ['reversed', false]);
  assert.equal(await gross(), before, 'a reversal frees nothing under the cap');
  assert.ok(reversed.verifiedAt, 'the verification stays in the history');
  assert.ok(await AuditLog.exists({ action: 'payment.approve', entityId: reversed.publicId }));
  assert.ok(await AuditLog.exists({ action: 'payment.reverse', entityId: reversed.publicId }));
  assert.equal(await EmailMessage.countDocuments({ paymentId: item.payment._id, purpose: 'reversed' }), 1);
  assert.match((await request(context.app).get(item.path)).text, /was reversed/);
  await assert.rejects(voidTransaction('maribank', entry._id, { reason: WHY, codeConfirmed: true }, FINANCE), { code: 'ENTRY_IN_USE' });
  await assert.rejects(askRefund(item, 100), { code: 'INVALID_STATE' });

  const other = await verifiedPayment();
  await assert.rejects(reversePayment(await input(other, { ...extra, transferId: entry._id }), FINANCE), { code: /TRANSFER_/ });
});

test('dispute pages: only a Finance Admin can use them, with a new code', async () => {
  const item = await verifiedPayment();
  const page = `/admin/payments/${item.payment.publicId}`;
  const reviewer = await signIn(context.app, await makeUser('payment_admin'));
  assert.doesNotMatch((await reviewer.agent.get(page)).text, /Mark as disputed/);
  const user = await makeUser('finance_admin');
  const { agent, secret } = await signIn(context.app, user);
  const post = async (path, extra = {}) => {
    await User.collection.updateOne({ _id: user._id }, { $set: { 'mfa.lastStep': 0 } });
    return postForm(agent, page, `${page}/${path}`, { version: (await reload(item)).version, reason: WHY, code: totpCode(secret, currentStep()), ...extra });
  };
  for (const path of ['dispute', 'dispute/close', 'reverse']) {
    assert.equal((await postForm(reviewer.agent, page, `${page}/${path}`, { version: 1, reason: WHY })).status, 403);
  }
  assert.equal((await post('dispute', { code: '' })).status, 422);
  assert.equal((await post('dispute')).status, 303);
  assert.match((await agent.get(page)).text, /No money-out entry of exactly PHP 1,099\.00/);
  const entry = await record({ direction: 'out' });
  assert.match((await agent.get(page)).text, /Which entry took it back/);
  assert.equal((await post('reverse', { transfer: String(entry._id) })).status, 303);
  assert.match((await agent.get(page)).text, /Reversed by the bank/);
});
