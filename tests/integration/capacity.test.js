import { createViaApi, makeCheckout, makeMethods, makeProject, makeUser, paymentBody, postForm, receipt, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import request from 'supertest';
import { withTransaction } from '../../src/lib/database.js';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { grantRole } from '../../src/modules/auth/auth.service.js';
import { BankTransaction, BankUsagePeriod, CheckoutReservation, ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { capacityOf, classifyCredit, countersMatch, ensureAccount, ensurePeriod, recordTransaction, reconcile, reserve, updateAccount } from '../../src/modules/capacity/capacity.service.js';
import { nextPeriodStart, parseManilaTime, periodKeyOf, periodStart } from '../../src/modules/capacity/period.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { approvePayment } from '../../src/modules/review/review.service.js';

const context = useApp();
const ACTOR = { actorType: 'user', actorId: 'finance-test' };
const LIMIT = 24_000_000; // PHP 250,000 cap less PHP 10,000 buffer
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
const credit = (amountMinor, extra = {}) => ({ direction: 'in', amountMinor, receiptAt: new Date(), reference: '', note: '', classification: 'external', confirmedDistinct: true, ...extra });
const reload = (payment) => Payment.findById(payment._id);
const http = () => request(context.app);

let shop;
beforeEach(async () => {
  shop = await makeProject();
  await makeMethods(shop.project);
});

// Each test starts from an empty bank. The raw driver bypasses the append-only guard on purpose.
afterEach(async () => {
  for (const { _id } of await ReceivingAccount.find()) {
    for (const { periodKey } of await BankUsagePeriod.find({ accountId: _id, closed: false })) {
      assert.ok(await countersMatch(_id, periodKey), `counters drifted in ${periodKey}`);
    }
  }
  for (const model of [ReceivingAccount, BankUsagePeriod, CheckoutReservation, BankTransaction]) {
    await model.collection.deleteMany({});
  }
  await PaymentMethod.updateMany({}, { enabled: true });
});

async function open(amountMinor = 109_900) {
  const response = await createViaApi(context.app, shop.key, paymentBody({ amountMinor }));
  return { payment: await Payment.findOne({ publicId: response.body.paymentId }), path: new URL(response.body.checkoutUrl).pathname };
}
const choose = async (payment, provider = 'maribank') => selectMethod(await reload(payment), (await PaymentMethod.findOne({ provider }))._id);
const numbers = async (provider = 'maribank', now = new Date()) => {
  const { period, available } = await capacityOf(provider, { now });
  return { gross: period.grossMinor, pending: period.pendingMinor, reserved: period.reservedMinor, available };
};
const sendProof = async (path) =>
  http().post(`${path}/proofs`).set('Accept', 'application/json').field('reference', 'REF 0012345').attach('proof', await receipt(), 'r.png');
/** Pretend the checkout happened a while ago and its time has passed. */
async function age(payment, minutes = 60) {
  const [createdAt, expiresAt] = [minutesAgo(minutes), minutesAgo(minutes - 30)];
  await Payment.collection.updateOne({ _id: payment._id }, { $set: { createdAt, expiresAt } });
  await CheckoutReservation.collection.updateMany({ paymentId: payment._id }, { $set: { createdAt, expiresAt } });
  await ReceivingAccount.updateMany({}, { reconciledThrough: minutesAgo(minutes + 1) });
}

test('Manila month boundaries are exact', () => {
  assert.equal(periodKeyOf(new Date('2026-12-31T15:59:59.999Z')), '2026-12');
  assert.equal(periodKeyOf(new Date('2026-12-31T16:00:00.000Z')), '2027-01');
  assert.equal(nextPeriodStart('2026-12').toISOString(), '2026-12-31T16:00:00.000Z');
  assert.equal(nextPeriodStart('2027-01').toISOString(), '2027-01-31T16:00:00.000Z');
  assert.equal(parseManilaTime('2026-12-24T18:30').toISOString(), '2026-12-24T10:30:00.000Z');
  assert.equal(parseManilaTime('2026-02-31T10:00'), null);
  assert.equal(parseManilaTime({ $gt: '' }), null);
});

test('the documented example: 225k received, 10k pending, 5k reserved leaves 10k before the buffer', async () => {
  const account = await ensureAccount('maribank');
  await ReceivingAccount.updateOne({ _id: account._id }, { bufferMinor: 0 });
  await recordTransaction('maribank', credit(22_500_000), ACTOR);
  const proofed = await open(1_000_000);
  await choose(proofed.payment);
  assert.equal((await sendProof(proofed.path)).status, 201);
  await choose((await open(500_000)).payment);
  assert.deepEqual(await numbers(), { gross: 22_500_000, pending: 1_000_000, reserved: 500_000, available: 1_000_000 });
  await assert.rejects(choose((await open(1_100_000)).payment), { code: 'METHOD_UNAVAILABLE' });
  await choose((await open(109_900)).payment);
});

test('T11: parallel checkouts near the cap never pass it', async () => {
  await recordTransaction('maribank', credit(LIMIT - 3 * 109_900), ACTOR);
  const checkouts = [];
  for (let index = 0; index < 12; index += 1) {
    checkouts.push(await open());
  }
  const results = await Promise.allSettled(checkouts.map(({ payment }) => choose(payment)));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 3);
  assert.ok(results.filter((result) => result.status === 'rejected').every((result) => result.reason.code === 'METHOD_UNAVAILABLE'));
  assert.equal((await numbers()).available, 0);
  assert.equal(await Payment.countDocuments({ projectId: shop.project._id, qrShownAt: { $ne: null } }), 3, 'refused checkouts never show a QR');
});

test('parallel and repeated choices for one payment reserve once', async () => {
  const { payment } = await open();
  await Promise.allSettled(Array.from({ length: 6 }, () => choose(payment)));
  await choose(payment);
  assert.equal((await numbers()).reserved, 109_900);
});

test('switching bank keeps the first reservation, and switching back does not add another', async () => {
  const { payment } = await open();
  await choose(payment, 'maribank');
  await choose(payment, 'cimb');
  assert.equal((await numbers('maribank')).reserved, 109_900);
  assert.equal((await numbers('cimb')).reserved, 109_900);
  await choose(payment, 'maribank');
  const states = await CheckoutReservation.find({ paymentId: payment._id }).sort({ _id: 1 });
  assert.deepEqual(states.map((item) => item.state), ['active', 'held']);
  assert.equal((await numbers('maribank')).reserved, 109_900);
});

test('T12, T14: outside deposits count once, and money out frees nothing', async () => {
  await recordTransaction('maribank', credit(5_000_000, { reference: 'AB-12 34' }), ACTOR);
  await assert.rejects(recordTransaction('maribank', credit(5_000_000, { reference: 'ab1234' }), ACTOR), { code: 'DUPLICATE_REFERENCE' });
  const parallel = await Promise.allSettled([1, 2, 3].map(() => recordTransaction('maribank', credit(100_000, { reference: 'SAME' }), ACTOR)));
  assert.equal(parallel.filter((result) => result.status === 'fulfilled').length, 1);
  await recordTransaction('maribank', credit(4_000_000, { direction: 'out' }), ACTOR);
  assert.deepEqual(await numbers(), { gross: 5_100_000, pending: 0, reserved: 0, available: LIMIT - 5_100_000 });
});

test('T09: equal credits without a reference need confirmation, then both count', async () => {
  const receiptAt = minutesAgo(5);
  const entry = credit(109_900, { receiptAt, confirmedDistinct: false });
  await recordTransaction('maribank', entry, ACTOR);
  await assert.rejects(recordTransaction('maribank', entry, ACTOR), { code: 'POSSIBLE_DUPLICATE' });
  await recordTransaction('maribank', { ...entry, confirmedDistinct: true }, ACTOR);
  assert.equal((await numbers()).gross, 219_800);
});

test('T13: a matched credit replaces the pending amount and does not verify the payment', async () => {
  const { payment, path } = await open();
  await choose(payment);
  await sendProof(path);
  assert.deepEqual(await numbers(), { gross: 0, pending: 109_900, reserved: 0, available: LIMIT - 109_900 });
  const match = { classification: 'checkout', paymentId: payment.publicId };
  await assert.rejects(recordTransaction('maribank', credit(109_800, match), ACTOR), { code: 'AMOUNT_MISMATCH' });
  await assert.rejects(recordTransaction('cimb', credit(109_900, match), ACTOR), { code: 'PAYMENT_NOT_FOUND' });
  assert.equal((await numbers()).gross, 0, 'refused entries leave nothing behind');
  await recordTransaction('maribank', credit(109_900, match), ACTOR);
  assert.deepEqual(await numbers(), { gross: 109_900, pending: 0, reserved: 0, available: LIMIT - 109_900 });
  await assert.rejects(recordTransaction('maribank', credit(109_900, match), ACTOR), { code: 'ALREADY_MATCHED' });
  const after = await reload(payment);
  assert.deepEqual([after.state, after.verifiedAt], ['proof_submitted', null]);
});

test('money recorded before the proof arrives is not counted again', async () => {
  const { payment, path } = await open();
  await choose(payment);
  await recordTransaction('maribank', credit(109_900, { classification: 'checkout', paymentId: payment.publicId.toLowerCase() }), ACTOR);
  assert.equal((await sendProof(path)).status, 201);
  assert.deepEqual(await numbers(), { gross: 109_900, pending: 0, reserved: 0, available: LIMIT - 109_900 });
});

test('T16: a full bank is not offered, and both full means no QR at all', async () => {
  const waiting = await open();
  await choose(waiting.payment, 'maribank');
  await recordTransaction('maribank', credit(LIMIT), ACTOR);
  await recordTransaction('cimb', credit(LIMIT + 5_000_000), ACTOR); // unexpected credits still count past the cap
  const { path } = await open();
  assert.match((await http().get(path)).text, /No payment method is available right now/);
  const { body } = await http().get('/api/v1/payment-methods?currency=PHP&amountMinor=109900').set('Authorization', `Bearer ${shop.key}`);
  assert.deepEqual(body.methods.map((method) => method.available), [false, false, false]);
  assert.match((await http().get(waiting.path)).text, /Sample QR code/, 'a reserved checkout stays open');
  assert.equal((await numbers('cimb')).gross, LIMIT + 5_000_000);
});

test('T18: a stale, missing or paused bank check closes new checkouts but not proof', async () => {
  const waiting = await open();
  await choose(waiting.payment);
  for (const change of [{ reconciledThrough: null }, { reconciledThrough: minutesAgo(24 * 60 + 1) }, { reconciledThrough: new Date(), paused: true }]) {
    await ReceivingAccount.updateMany({}, change);
    await assert.rejects(choose((await open()).payment), { code: 'METHOD_UNAVAILABLE' });
  }
  const page = await http().get(waiting.path);
  assert.match(page.text, /Do not pay with MariBank now/);
  assert.equal((await http().get(`${waiting.path}/qr.png`)).status, 404);
  assert.equal((await sendProof(waiting.path)).status, 201);
});

test('pausing while checkouts race leaves no reservation made under old settings', async () => {
  const checkouts = [await open(), await open(), await open(), await open()];
  const account = await ensureAccount('maribank');
  const settings = { capMinor: 100, bufferMinor: 0, staleHours: 24, paused: false, reason: 'Bank limit changed', version: account.version };
  const [update, ...results] = await Promise.allSettled([updateAccount('maribank', settings, ACTOR), ...checkouts.map(({ payment }) => choose(payment))]);
  assert.equal(update.status, 'fulfilled');
  const accepted = results.filter((result) => result.status === 'fulfilled').length;
  assert.equal((await numbers()).reserved, accepted * 109_900);
  await assert.rejects(choose((await open()).payment), { code: 'METHOD_UNAVAILABLE' });
});

test('limits can be tightened but never raised above the approved policy', async () => {
  const { version } = await ensureAccount('cimb');
  const base = { capMinor: 25_000_000, bufferMinor: 1_000_000, staleHours: 24, paused: false, reason: 'Test change', version };
  for (const change of [{ capMinor: 25_000_001 }, { bufferMinor: -1 }, { bufferMinor: 25_000_001 }, { staleHours: 25 }, { staleHours: NaN }]) {
    await assert.rejects(updateAccount('cimb', { ...base, ...change }, ACTOR), { status: 422 });
  }
  await updateAccount('cimb', { ...base, capMinor: 10_000_000 }, ACTOR);
  await assert.rejects(updateAccount('cimb', base, ACTOR), { code: 'VERSION_CONFLICT' });
  assert.equal((await numbers('cimb')).available, 9_000_000);
});

test('expiry alone frees nothing; a matching bank check releases the room and the order', async () => {
  const { payment } = await open();
  await choose(payment);
  await age(payment);
  await http().get(`/api/v1/payments/${payment.publicId}`).set('Authorization', `Bearer ${shop.key}`);
  assert.equal((await reload(payment)).state, 'expired');
  assert.equal((await numbers()).reserved, 109_900);
  await recordTransaction('maribank', credit(700_000), ACTOR);
  await assert.rejects(reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 800_000 }, ACTOR), { code: 'TOTAL_MISMATCH' });
  assert.equal((await numbers()).reserved, 109_900);
  const record = await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 700_000 }, ACTOR);
  assert.deepEqual([record.releasedCount, record.releasedMinor], [1, 109_900]);
  assert.equal((await numbers()).reserved, 0);
  assert.equal((await reload(payment)).holdsOrder, false);
});

test('a check keeps room for open sessions, sent proof and unexplained equal credits', async () => {
  const live = await open();
  await choose(live.payment);
  const proofed = await open();
  await choose(proofed.payment);
  await sendProof(proofed.path);
  const unpaid = await open(200_000);
  await choose(unpaid.payment);
  await age(unpaid.payment);
  const unknown = await recordTransaction('maribank', credit(200_000, { classification: 'unknown', receiptAt: minutesAgo(40) }), ACTOR);
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 200_000 }, ACTOR);
  assert.deepEqual(await numbers(), { gross: 200_000, pending: 109_900, reserved: 309_900, available: LIMIT - 619_800 });

  await classifyCredit('maribank', unknown._id, { classification: 'checkout', paymentId: unpaid.payment.publicId }, ACTOR);
  assert.deepEqual(await numbers(), { gross: 200_000, pending: 109_900, reserved: 109_900, available: LIMIT - 419_800 });
  await assert.rejects(classifyCredit('maribank', unknown._id, { classification: 'external' }, ACTOR), { code: 'ALREADY_CLASSIFIED' });
});

test('T15: proof after a release adds the amount back, even past the cap', async () => {
  const { payment, path } = await open();
  await choose(payment);
  await age(payment);
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 0 }, ACTOR);
  await recordTransaction('maribank', credit(LIMIT), ACTOR);
  assert.equal((await sendProof(path)).body.status, 'review_required');
  assert.deepEqual(await numbers(), { gross: LIMIT, pending: 109_900, reserved: 0, available: 0 });
});

test('a bank check cannot go backwards, into the future, or skip the end of a month', async () => {
  const total = { statementGrossMinor: 0 };
  const now = new Date('2027-02-10T04:00:00Z');
  const account = await ensureAccount('cimb');
  await ReceivingAccount.updateOne({ _id: account._id }, { reconciledThrough: new Date('2027-01-30T04:00:00Z') });
  await assert.rejects(reconcile('cimb', { ...total, coveredThrough: new Date('2027-01-29T04:00:00Z') }, ACTOR, now), { code: 'ALREADY_COVERED' });
  await assert.rejects(reconcile('cimb', { ...total, coveredThrough: new Date('2027-02-11T04:00:00Z') }, ACTOR, now), { code: 'FUTURE_DATE' });
  await assert.rejects(reconcile('cimb', { ...total, coveredThrough: now }, ACTOR, now), { code: 'MONTH_NOT_FINISHED' });
  await reconcile('cimb', { ...total, coveredThrough: new Date(periodStart('2027-02') - 1) }, ACTOR, now);
  await reconcile('cimb', { ...total, coveredThrough: now }, ACTOR, now);
});

test('T17: a new month carries open amounts, stays closed until checked, and late credits count in their own month', async () => {
  const december = new Date('2030-12-31T15:50:00Z');
  const january = new Date('2030-12-31T16:05:00Z');
  const account = await ensureAccount('maribank');
  await ReceivingAccount.updateOne({ _id: account._id }, { reconciledThrough: new Date('2030-12-31T15:00:00Z') });
  await ensurePeriod(account._id, december);
  const payments = [(await open()).payment, (await open()).payment];
  for (const payment of payments) {
    await withTransaction((session) => reserve({ payment, account, expiresAt: new Date('2030-12-31T16:20:00Z'), now: december }, session));
  }

  const opened = await Promise.all(Array.from({ length: 5 }, () => ensurePeriod(account._id, january)));
  assert.equal(new Set(opened.map((period) => String(period._id))).size, 1);
  assert.deepEqual(await numbers('maribank', january), { gross: 0, pending: 0, reserved: 219_800, available: LIMIT - 219_800 });
  const old = await BankUsagePeriod.findOne({ accountId: account._id, periodKey: '2030-12' });
  assert.deepEqual([old.closed, old.reservedMinor], [true, 0]);
  assert.equal((await capacityOf('maribank', { now: january })).fresh, false, 'recent check, but from last month');

  const next = (await open()).payment;
  await assert.rejects(withTransaction((session) => reserve({ payment: next, account, expiresAt: january, now: january }, session)), { code: 'METHOD_UNAVAILABLE' });
  await assert.rejects(withTransaction((session) => reserve({ payment: next, account, expiresAt: december, now: december }, session)), { code: 'METHOD_UNAVAILABLE' }, 'closed month accepts nothing');

  await recordTransaction('maribank', credit(109_900, { classification: 'checkout', paymentId: payments[0].publicId, receiptAt: new Date('2030-12-31T15:55:00Z') }), ACTOR, january);
  assert.equal((await BankUsagePeriod.findById(old._id)).grossMinor, 109_900);
  assert.deepEqual(await numbers('maribank', january), { gross: 0, pending: 0, reserved: 109_900, available: LIMIT - 109_900 });

  await reconcile('maribank', { coveredThrough: new Date(periodStart('2031-01') - 1), statementGrossMinor: 109_900 }, ACTOR, january);
  await reconcile('maribank', { coveredThrough: january, statementGrossMinor: 0 }, ACTOR, january);
  assert.equal((await capacityOf('maribank', { now: january })).accepts, true);
});

/** The customer sees both banks, sends proof for CIMB, but the money arrived at MariBank. */
async function paidAtFirstBank() {
  const { payment, path } = await open();
  await choose(payment, 'maribank');
  await choose(payment, 'cimb');
  assert.equal((await sendProof(path)).status, 201);
  await age(payment);
  await Payment.collection.updateOne({ _id: payment._id }, { $set: { state: 'pending_manual_verification' } });
  const money = await recordTransaction('maribank', credit(109_900, { classification: 'unknown', receiptAt: minutesAgo(40) }), ACTOR);
  const { version } = await reload(payment);
  await approvePayment({ paymentId: payment._id, version, creditId: money._id, reason: 'Paid at the first bank', codeConfirmed: true }, ACTOR);
  return payment;
}

test('R02: room at a second bank is released once the payment is verified through the first', async () => {
  const payment = await paidAtFirstBank();
  assert.equal((await reload(payment)).state, 'verified');
  assert.equal((await numbers('cimb')).pending, 109_900, 'approval alone frees nothing');
  const record = await reconcile('cimb', { coveredThrough: new Date(), statementGrossMinor: 0 }, ACTOR);
  assert.deepEqual([record.releasedCount, record.releasedMinor], [1, 109_900]);
  assert.deepEqual(await numbers('cimb'), { gross: 0, pending: 0, reserved: 0, available: LIMIT });
  assert.equal((await numbers('maribank')).gross, 109_900);
  assert.equal((await reload(payment)).holdsOrder, true, 'a paid order stays paid');
});

test('R02: an unexplained equal credit at the second bank keeps the room, because the customer may have paid twice', async () => {
  await paidAtFirstBank();
  await recordTransaction('cimb', credit(109_900, { classification: 'unknown', receiptAt: minutesAgo(20) }), ACTOR);
  await reconcile('cimb', { coveredThrough: new Date(), statementGrossMinor: 109_900 }, ACTOR);
  assert.equal((await numbers('cimb')).pending, 109_900);
});

test('R03: once money is matched, choosing a method again adds no room and shows no other QR', async () => {
  const { payment, path } = await open();
  await choose(payment, 'maribank');
  await recordTransaction('maribank', credit(109_900, { classification: 'checkout', paymentId: payment.publicId }), ACTOR);
  for (const provider of ['maribank', 'cimb']) {
    await assert.rejects(choose(payment, provider), { code: 'MONEY_BEING_CHECKED' });
  }
  assert.deepEqual(await numbers('maribank'), { gross: 109_900, pending: 0, reserved: 0, available: LIMIT - 109_900 });
  assert.equal((await numbers('cimb')).reserved, 0);
  const page = (await http().get(`${path}?change=1`)).text;
  assert.match(page, /Do not pay again/);
  assert.doesNotMatch(page, /qr\.png|name="method"/);
  assert.equal((await http().get(`${path}/qr.png`)).status, 404);
  assert.equal((await sendProof(path)).status, 201, 'proof is still welcome');
});

test('a bank check never frees an order whose money is matched at another bank', async () => {
  const { payment } = await open();
  await choose(payment, 'maribank');
  await choose(payment, 'cimb');
  await age(payment);
  await recordTransaction('maribank', credit(109_900, { classification: 'checkout', paymentId: payment.publicId, receiptAt: minutesAgo(40) }), ACTOR);
  await reconcile('cimb', { coveredThrough: new Date(), statementGrossMinor: 0 }, ACTOR);
  assert.equal((await numbers('cimb')).reserved, 0);
  const after = await reload(payment);
  assert.deepEqual([after.state, after.holdsOrder], ['expired', true]);
});

test('R09: a credit added inside a checked time closes the bank until its total agrees again', async () => {
  await recordTransaction('maribank', credit(300_000), ACTOR);
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 300_000 }, ACTOR);
  await recordTransaction('maribank', credit(50_000, { direction: 'out', receiptAt: minutesAgo(10) }), ACTOR);
  assert.equal((await capacityOf('maribank')).fresh, true, 'money out is not part of the check');
  await recordTransaction('maribank', credit(200_000, { receiptAt: minutesAgo(10) }), ACTOR);
  assert.equal((await capacityOf('maribank')).fresh, false);
  await assert.rejects(reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 300_000 }, ACTOR), { code: 'TOTAL_MISMATCH' });
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 500_000 }, ACTOR);
  assert.equal((await capacityOf('maribank')).fresh, true);
});

test('R09: a credit and a bank check at the same moment never leave an unchecked credit in a checked time', async () => {
  for (let round = 0; round < 5; round += 1) {
    const before = (await numbers()).gross;
    const [check] = await Promise.allSettled([
      reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: before }, ACTOR),
      recordTransaction('maribank', credit(1_000, { receiptAt: minutesAgo(1) }), ACTOR),
    ]);
    assert.equal((await numbers()).gross, before + 1_000);
    const { account } = await capacityOf('maribank');
    assert.ok(account.needsCheck || (check.status === 'rejected' && check.reason.code === 'TOTAL_MISMATCH'), 'the check never covers a credit that it did not see');
    await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: before + 1_000 }, ACTOR);
  }
});

test('drifted counters stop the bank check instead of being hidden', async () => {
  const { account, period } = await capacityOf('cimb');
  await BankUsagePeriod.updateOne({ _id: period._id }, { $inc: { reservedMinor: 5 } });
  await assert.rejects(reconcile('cimb', { coveredThrough: new Date(), statementGrossMinor: 0 }, ACTOR), { code: 'COUNTER_MISMATCH' });
  await BankUsagePeriod.updateOne({ _id: period._id }, { $inc: { reservedMinor: -5 } });
  assert.ok(await countersMatch(account._id, period.periodKey));
});

test('recorded money cannot be edited or deleted', async () => {
  const entry = await recordTransaction('maribank', credit(500), ACTOR);
  await assert.rejects(BankTransaction.updateOne({ _id: entry._id }, { amountMinor: 1 }), /append-only/);
  await assert.rejects(BankTransaction.deleteOne({ _id: entry._id }), /append-only/);
  await BankTransaction.findOneAndUpdate({ _id: entry._id }, { $set: { amountMinor: 1 } });
  assert.equal((await BankTransaction.findById(entry._id)).amountMinor, 500);
});

test('admin: finance records and checks, others cannot, and problems show on the page', async () => {
  const checkout = await makeCheckout(context.app);
  const owner = await makeUser('super_admin');
  const { agent } = await signIn(context.app, owner);
  const page = '/admin/limits/cimb';
  const time = (date) => new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 16);
  const entry = { direction: 'in', amount: '1,500.00', receiptAt: time(minutesAgo(3)), reference: 'BANK-1', classification: 'external' };
  assert.equal((await postForm(agent, page, `${page}/transactions`, entry)).status, 403);
  await grantRole(owner.email, 'finance_admin');
  assert.equal((await postForm(agent, page, `${page}/transactions`, { ...entry, amount: '1500.5' })).status, 422);
  assert.equal((await postForm(agent, page, `${page}/transactions`, { ...entry, classification: '' })).status, 422);
  assert.equal((await postForm(agent, page, `${page}/transactions`, entry)).status, 303);
  const duplicate = await postForm(agent, page, `${page}/transactions`, entry);
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.text, /already recorded for this bank/);
  await ReceivingAccount.updateOne({ provider: 'cimb' }, { reconciledThrough: null });
  assert.match((await agent.get('/admin')).text, /Closed: never checked/);
  const wrong = await postForm(agent, page, `${page}/checks`, { coveredThrough: time(new Date()), total: '0' });
  assert.match(wrong.text, /PHP 1,500\.00 is recorded/);
  assert.equal((await postForm(agent, page, `${page}/checks`, { coveredThrough: time(new Date()), total: '1500' })).status, 303);
  assert.equal((await capacityOf('cimb')).accepts, true);
  const { version } = await ensureAccount('cimb');
  const paused = await postForm(agent, `${page}/settings`, `${page}/settings`, { version, cap: '200,000.00', buffer: '10000', staleHours: '12', paused: 'on', reason: 'Bank asked us to stop' });
  assert.equal(paused.status, 303);
  assert.equal((await AuditLog.findOne({ action: 'capacity.settings', actorId: String(owner._id) })).after.capMinor, 20_000_000);
  assert.equal((await agent.get('/admin/limits/paypal')).status, 404);

  const { agent: project } = await signIn(context.app, await makeUser('project_admin', checkout.project._id));
  assert.equal((await project.get('/admin/limits')).status, 403);
  assert.doesNotMatch((await project.get('/admin')).text, /Bank limits/);
});
