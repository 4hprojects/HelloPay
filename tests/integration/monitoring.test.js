import { createViaApi, makeCheckout, makeMethods, makeProject, makeUser, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import mongoose from 'mongoose';
import { config } from '../../src/config/index.js';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';
import { User } from '../../src/modules/auth/user.model.js';
import { BankTransaction, BankUsagePeriod, ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { capacityOf, recordTransaction, reconcile, voidTransaction } from '../../src/modules/capacity/capacity.service.js';
import { EmailMessage, EmailUsage } from '../../src/modules/email/email.model.js';
import { ALERTS_PER_DAY, CRITICAL_ALERTS_PER_DAY, openEmail } from '../../src/modules/email/email.outbox.js';
import { sendNextEmail } from '../../src/modules/email/email.service.js';
import { createMockProvider } from '../../src/modules/email/mock-provider.js';
import { BEAT_LIMIT_MS, CHECKS, collectProblems, offsiteProblems } from '../../src/modules/monitoring/checks.js';
import { holdAfterRestore, outboundHeld, releaseHold } from '../../src/modules/monitoring/hold.js';
import { checkIntegrity } from '../../src/modules/monitoring/integrity.js';
import { Alert, OperationRecord, SystemState, WorkerHeartbeat } from '../../src/modules/monitoring/monitor.model.js';
import { runMonitor, startHeartbeat, syncAlerts } from '../../src/modules/monitoring/monitor.service.js';
import { OcrJob } from '../../src/modules/ocr/ocr.model.js';
import { ApiCredential } from '../../src/modules/projects/project.model.js';
import { issueCredential } from '../../src/modules/projects/project.service.js';
import { TransactionAllocation } from '../../src/modules/payments/allocation.model.js';
import { Payment, PaymentEvent } from '../../src/modules/payments/payment.model.js';
import { approvePayment, closeDispute, confirmRefund, openDispute, requestRefund, reversePayment } from '../../src/modules/review/review.service.js';
import { Refund } from '../../src/modules/review/refund.model.js';
import { WebhookDelivery } from '../../src/modules/webhooks/webhook.model.js';
import { claimDelivery, configureWebhook } from '../../src/modules/webhooks/webhook.service.js';
import { sendProof } from '../helpers/proofs.js';

const context = useApp();
const ACTOR = { actorType: 'user', actorId: 'admin-test' };
const MINUTE = 60_000;
const DAY = 86_400_000;
const later = (ms) => new Date(Date.now() + ms);
const one = (change = {}) => ({ key: 'test.one', severity: 'warning', level: 1, title: 'Something is wrong', detail: 'Do this', link: null, ...change });
const keys = async (name, now) => (await CHECKS[name](now ?? new Date())).map((item) => `${item.key}:${item.severity}`);

beforeEach(async () => {
  for (const model of [Alert, EmailMessage, EmailUsage, OperationRecord, SystemState, WorkerHeartbeat, WebhookDelivery, User]) {
    await model.collection.deleteMany({});
  }
});

const bank = (extra) => recordTransaction('maribank', { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true, ...extra }, ACTOR);
const input = async (payment, extra) => ({ paymentId: payment._id, version: (await Payment.findById(payment._id)).version, reason: 'Checked in the bank app', codeConfirmed: true, ...extra });
async function paidPayment() {
  const checkout = await sendProof(context.app);
  await approvePayment(await input(checkout.payment, { creditId: (await bank())._id }), ACTOR);
  return checkout;
}
async function makeAdmin() {
  const user = await makeUser('super_admin');
  await User.updateOne({ _id: user._id }, { 'mfa.enabledAt': new Date() });
  return user;
}

test('a stopped worker is noticed, and a beating one is not', async () => {
  assert.deepEqual(await keys('workers'), ['worker.receipts:critical', 'worker.notifier:critical']);
  await startHeartbeat('receipts');
  assert.deepEqual(await keys('workers'), ['worker.notifier:critical']);
  assert.deepEqual(await keys('workers', later(BEAT_LIMIT_MS + 1000)), ['worker.receipts:critical', 'worker.notifier:critical']);
});

test('waiting work, old reviews and unexplained credits are noticed', async () => {
  const { payment } = await sendProof(context.app);
  assert.deepEqual(await keys('reviews'), []);
  assert.deepEqual(await keys('reviews', later(DAY + MINUTE)), ['review.old:warning']);
  await OcrJob.updateMany({}, { state: 'queued', dueAt: new Date() });
  assert.deepEqual(await keys('receipts'), []);
  assert.deepEqual(await keys('receipts', later(6 * MINUTE)), ['receipts.late:warning']);
  await OcrJob.updateMany({}, { state: 'done' });

  const credit = await bank();
  assert.deepEqual(await keys('credits'), ['credits.unknown:info']);
  assert.deepEqual(await keys('credits', later(DAY + MINUTE)), ['credits.unknown:warning']);
  await approvePayment(await input(payment, { creditId: credit._id }), ACTOR);
  assert.deepEqual(await keys('credits'), []);

  const { project, key } = await makeProject();
  await configureWebhook(project._id, { url: 'http://localhost:4999/events', reason: 'Set up for testing' }, ACTOR);
  await createViaApi(context.app, key);
  assert.deepEqual(await keys('updates', later(6 * MINUTE)), ['updates.late:warning']);
  await WebhookDelivery.updateMany({}, { state: 'failed' });
  assert.deepEqual(await keys('updates'), ['updates.failed:warning']);
});

test('bank alerts follow the check time, the use levels and the cap', async () => {
  const { project } = await makeProject();
  await makeMethods(project);
  const { account, period } = await capacityOf('cimb');
  const cimb = async (now) => (await CHECKS.banks(now ?? new Date())).filter((item) => item.key.endsWith('.cimb')).map((item) => `${item.key}:${item.severity}:${item.level}`);
  const use = (grossMinor) => BankUsagePeriod.updateOne({ _id: period._id }, { grossMinor });
  assert.deepEqual(await cimb(), []);
  await ReceivingAccount.updateOne({ _id: account._id }, { reconciledThrough: new Date(Date.now() - 25 * 3_600_000) });
  assert.deepEqual(await cimb(), ['bank.check.cimb:warning:1']);
  await ReceivingAccount.updateOne({ _id: account._id }, { reconciledThrough: new Date() });
  for (const [percent, expected] of [[74, null], [75, 'info:75'], [80, 'warning:80'], [90, 'critical:90'], [95, 'critical:95'], [100, 'critical:100']]) {
    await use(percent * 250_000);
    const found = await cimb();
    assert.equal(found.find((item) => item.startsWith('bank.usage')) ?? null, expected && `bank.usage.cimb:${expected}`);
    assert.ok(found.includes('bank.counters.cimb:critical:2'), 'a counter without entries is an error');
  }
  await use(25_000_100);
  assert.ok((await cimb()).includes('bank.over.cimb:critical:2'));
  await use(0);
});

test('backups, restore tests and failed record checks are noticed', async () => {
  const add = (kind, ok, age = 0) => OperationRecord.collection.insertOne({ environment: 'test', kind, ok, detail: 'x', createdAt: new Date(Date.now() - age) });
  assert.deepEqual(await keys('recovery'), ['backup.old:warning', 'restore.old:info']);
  await add('backup', true, 3 * DAY);
  await add('restore_test', true);
  await add('integrity', true);
  assert.deepEqual(await keys('recovery'), ['backup.old:critical']);
  await add('backup', true);
  assert.deepEqual(await keys('recovery'), []);
  await add('integrity', false);
  await add('restore_test', false);
  assert.deepEqual((await keys('recovery')).sort(), ['integrity.failed:critical', 'restore.failed:critical']);
});

test('a failed, old or missing off-site copy is noticed', () => {
  const now = new Date();
  const record = (ok, age) => ({ ok, createdAt: new Date(now - age) });
  const level = (latest, good) => offsiteProblems(latest, good, now).map((item) => item.severity);
  const fresh = record(true, DAY / 24);
  assert.deepEqual(level(fresh, fresh), []);
  assert.deepEqual(level(null, null), ['warning']);
  assert.deepEqual(level(record(false, 0), null), ['warning']);
  assert.deepEqual(level(record(false, 0), fresh), ['warning']);
  assert.deepEqual(level(record(false, 0), record(true, 3 * DAY)), ['critical']);
  const old = record(true, 1.2 * DAY);
  assert.deepEqual(level(old, old), ['warning']);
});

test('a health check that breaks is an alert itself', async () => {
  const problems = await collectProblems(new Date(), { banks: async () => { throw new Error('boom'); }, workers: async () => [one()] });
  assert.deepEqual(problems.map((item) => item.key), ['monitor.banks', 'test.one']);
});

test('staff get one email when a problem starts or gets worse, not every minute', async () => {
  await makeAdmin();
  await makeUser('finance_admin');
  const start = new Date();
  const at = (minutes) => new Date(start.getTime() + minutes * MINUTE);
  const mails = () => EmailMessage.countDocuments({ purpose: 'alert' });
  await syncAlerts([one(), one({ key: 'test.note', severity: 'info', level: 0 })], at(0));
  await syncAlerts([one()], at(1));
  assert.equal(await mails(), 1);
  assert.equal((await Alert.findOne({ key: 'test.note' })).closedAt.getTime(), at(1).getTime());
  await syncAlerts([one({ level: 90, severity: 'critical' })], at(2));
  assert.equal(await mails(), 2);
  await syncAlerts([one({ level: 80 })], at(3));
  await syncAlerts([one({ level: 90 })], at(4));
  assert.equal(await mails(), 2, 'moving around a limit is not news');
  await syncAlerts([], at(5));
  await syncAlerts([one({ level: 90 })], at(30));
  assert.equal(await mails(), 2, 'back within an hour: the same alert');
  await syncAlerts([], at(31));
  await syncAlerts([one()], at(95));
  assert.equal(await mails(), 3);
  assert.equal(await Alert.countDocuments({ key: 'test.one' }), 2);
  assert.match(openEmail(await EmailMessage.findOne()).text, /Something is wrong\nDo this/);
});

test('alert emails leave most of the quota to customers, and a solved problem is not mailed', async () => {
  await makeAdmin();
  for (let index = 0; index < ALERTS_PER_DAY + 5; index += 1) {
    await syncAlerts([one({ key: `test.${index}` })]);
  }
  assert.equal(await EmailMessage.countDocuments(), ALERTS_PER_DAY);
  assert.equal(await Alert.countDocuments(), ALERTS_PER_DAY + 5, 'every alert is still recorded');
  const provider = createMockProvider();
  assert.equal(await sendNextEmail(provider), 'suppressed');
  await EmailMessage.collection.deleteMany({});
  await syncAlerts([one({ key: 'test.last' })]);
  assert.equal(await sendNextEmail(provider), 'accepted');
});

test('R08: warnings cannot use up the emails for a critical alert', async () => {
  await makeAdmin();
  for (let index = 0; index < ALERTS_PER_DAY + 3; index += 1) {
    await syncAlerts([one({ key: `test.${index}` })]);
  }
  assert.equal(await EmailMessage.countDocuments(), ALERTS_PER_DAY);
  for (let index = 0; index < CRITICAL_ALERTS_PER_DAY + 3; index += 1) {
    await syncAlerts([one({ key: `bad.${index}`, severity: 'critical', level: 2 })]);
  }
  assert.equal(await EmailMessage.countDocuments(), ALERTS_PER_DAY + CRITICAL_ALERTS_PER_DAY, 'there is still an end');
});

test('R07: project keys in use are noticed before they expire', async () => {
  const { project, credential } = await makeProject();
  const severities = async () => (await CHECKS.keys(new Date())).filter((item) => item.link.endsWith(String(project._id))).map((item) => item.severity);
  const set = (key, change) => ApiCredential.updateOne({ _id: key._id }, change);
  const inDays = (days) => new Date(Date.now() + days * DAY);
  await set(credential, { expiresAt: inDays(1) });
  assert.deepEqual(await severities(), [], 'a key that nobody used stops nothing');
  for (const [days, expected] of [[15, []], [13, ['warning']], [2, ['critical']], [-1, ['critical']]]) {
    await set(credential, { expiresAt: inDays(days), lastUsedAt: new Date() });
    assert.deepEqual(await severities(), expected, `${days} days`);
  }
  const { credential: next } = await issueCredential(project, { label: 'next', scopes: ['payments:read'] }, ACTOR);
  await set(next, { lastUsedAt: new Date() });
  assert.deepEqual(await severities(), ['critical'], 'the old key is still in use');
  await set(credential, { lastUsedAt: inDays(-8) });
  assert.deepEqual(await severities(), [], 'the new key took over');
  await set(next, { revokedAt: new Date() });
  assert.deepEqual(await severities(), ['critical']);
  await set(credential, { revokedAt: new Date() });
  assert.deepEqual(await severities(), []);
});

test('several processes share one run a minute', async () => {
  const now = new Date();
  const runs = await Promise.all(Array.from({ length: 5 }, () => runMonitor(now)));
  assert.equal(runs.filter(Boolean).length, 1);
  assert.equal(await runMonitor(new Date(now.getTime() + 30_000)), false);
  assert.equal(await runMonitor(new Date(now.getTime() + 61_000)), true);
  assert.equal(await OperationRecord.countDocuments({ kind: 'integrity' }), 1, 'the record check runs every six hours');
  assert.equal(await Alert.countDocuments({ key: 'worker.notifier', closedAt: null }), 1);
});

test('R04: a record check that breaks is itself an alert, and hides no other alert', async () => {
  await makeAdmin();
  let runs = 0;
  const broken = { check: async () => { runs += 1; throw new Error('boom'); } };
  const start = Date.now();
  const at = (minutes) => new Date(start + minutes * MINUTE);
  assert.equal(await runMonitor(at(0), broken), true);
  const open = await Alert.distinct('key', { closedAt: null });
  assert.ok(open.includes('worker.notifier'), 'the other checks still ran');
  assert.ok(open.includes('integrity.unfinished'));
  assert.ok(!open.includes('integrity.failed'), 'nothing says that the records are wrong');
  assert.equal(await EmailMessage.countDocuments({ purpose: 'alert' }), 1);

  await runMonitor(at(2), broken);
  assert.equal(runs, 1, 'not again every minute');
  await runMonitor(at(31), broken);
  assert.equal(runs, 2);
  await runMonitor(at(62));
  assert.equal(await Alert.countDocuments({ key: 'integrity.unfinished', closedAt: null }), 0);
});

test('R04: a broken check does not hide records that were found wrong before', async () => {
  const add = (extra) => OperationRecord.create({ kind: 'integrity', ok: false, detail: 'x', ...extra });
  await add({});
  await add({ unfinished: true });
  const found = await keys('recovery');
  assert.ok(found.includes('integrity.failed:critical'));
  assert.ok(found.includes('integrity.unfinished:critical'));
});

test('T30: a restored copy sends nothing and opens no checkout until a person has checked it', async () => {
  const { project, key } = await makeProject();
  await makeMethods(project);
  await configureWebhook(project._id, { url: 'http://localhost:4999/events', reason: 'Set up for testing' }, ACTOR);
  await createViaApi(context.app, key);
  await makeAdmin();
  await syncAlerts([one()]);
  await holdAfterRestore('Restored from a backup');
  assert.equal(await claimDelivery(), null);
  assert.equal(await sendNextEmail(createMockProvider()), 'idle');
  assert.equal((await capacityOf('maribank')).accepts, false);
  assert.ok((await keys('recovery')).includes('recovery.hold:critical'));

  await assert.rejects(releaseHold({ reason: 'Compared with the bank', codeConfirmed: false }, ACTOR), /new code/);
  await assert.rejects(releaseHold({ reason: 'ok', codeConfirmed: true }, ACTOR), /what you checked/);
  await releaseHold({ reason: 'Compared with the bank', codeConfirmed: true }, ACTOR);
  await assert.rejects(releaseHold({ reason: 'Compared with the bank', codeConfirmed: true }, ACTOR), /already on/);
  assert.ok(await claimDelivery());
  assert.equal((await capacityOf('maribank')).accepts, false, 'the bank opens only after its own total is checked');
  const total = (await BankTransaction.find({ accountId: (await capacityOf('maribank')).account._id, direction: 'in', voidedAt: null })).reduce((sum, item) => sum + item.amountMinor, 0);
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: total }, ACTOR);
  assert.equal((await capacityOf('maribank')).accepts, true);
});

test('the record check passes on real flows and finds every kind of damage', async () => {
  const paid = await paidPayment();
  const refunded = await paidPayment();
  const refund = await requestRefund(await input(refunded.payment, { amountMinor: 9_900, destination: 'GCash 9876' }), ACTOR);
  const transfer = await bank({ direction: 'out', amountMinor: 9_900 });
  await confirmRefund(await input(refunded.payment, { refundId: refund._id, transferId: transfer._id }), ACTOR);
  // A disputed partial refund, and a payment the bank took back after a dispute, both agree with the records.
  const settle = { reason: 'Fictional dispute for the check', codeConfirmed: true };
  await openDispute(await input(refunded.payment, settle), ACTOR);
  assert.deepEqual((await checkIntegrity()).problems, []);
  await closeDispute(await input(refunded.payment, settle), ACTOR);
  const reversed = await paidPayment();
  const takenBack = await bank({ direction: 'out' });
  await reversePayment(await input(reversed.payment, { ...settle, transferId: takenBack._id }), ACTOR);
  const wrong = await bank({ amountMinor: 5_000 });
  await voidTransaction('maribank', wrong._id, { reason: 'Typed twice by mistake', codeConfirmed: true }, ACTOR);
  await makeCheckout(context.app);
  const clean = await checkIntegrity({ files: true });
  assert.deepEqual(clean.problems, []);
  assert.ok(clean.checked.paid >= 2 && clean.checked.files >= 2 && clean.checked.payments >= 3 && clean.checked.months >= 1);

  const raw = (model) => model.collection;
  const payments = raw(Payment);
  const allocation = await TransactionAllocation.findOne({ paymentId: paid.payment._id }).lean();
  const period = await BankUsagePeriod.findOne({ grossMinor: { $gt: 0 } }).lean();
  const event = await PaymentEvent.findOne({ paymentId: paid.payment._id, sequence: 2 }).lean();
  const state = await Payment.findById(refunded.payment._id).lean();
  const damage = [
    ['BANK_COUNTERS', () => raw(BankUsagePeriod).updateOne({ _id: period._id }, { $inc: { grossMinor: 1 } }), () => raw(BankUsagePeriod).updateOne({ _id: period._id }, { $inc: { grossMinor: -1 } })],
    ['PAID_WITHOUT_MONEY', () => raw(TransactionAllocation).deleteOne({ _id: allocation._id }), () => raw(TransactionAllocation).insertOne(allocation)],
    ['CREDIT_WITHOUT_PAYMENT', () => raw(TransactionAllocation).insertOne({ ...allocation, _id: new mongoose.Types.ObjectId(), paymentId: new mongoose.Types.ObjectId(), bankTransactionId: wrong._id }), () => raw(TransactionAllocation).deleteOne({ bankTransactionId: wrong._id })],
    ['CREDIT_MISMATCH', () => raw(TransactionAllocation).updateOne({ _id: allocation._id }, { $set: { allocatedMinor: 1 } }), () => raw(TransactionAllocation).updateOne({ _id: allocation._id }, { $set: { allocatedMinor: allocation.allocatedMinor } })],
    ['REFUND_STATE', () => raw(Refund).updateOne({ _id: refund._id }, { $set: { state: 'cancelled' } }), () => raw(Refund).updateOne({ _id: refund._id }, { $set: { state: 'sent' } })],
    ['REFUND_STATE', () => raw(Refund).updateOne({ paymentId: reversed.payment._id }, { $set: { kind: 'refund' } }), () => raw(Refund).updateOne({ paymentId: reversed.payment._id }, { $set: { kind: 'reversal' } })],
    ['REFUND_WITHOUT_TRANSFER', () => raw(Refund).updateOne({ _id: refund._id }, { $set: { bankTransactionId: wrong._id } }), () => raw(Refund).updateOne({ _id: refund._id }, { $set: { bankTransactionId: transfer._id } })],
    ['HISTORY_GAP', () => raw(PaymentEvent).deleteOne({ _id: event._id }), () => raw(PaymentEvent).insertOne(event)],
    ['HISTORY_GAP', () => payments.updateOne({ _id: state._id }, { $inc: { version: 1 } }), () => payments.updateOne({ _id: state._id }, { $inc: { version: -1 } })],
  ];
  for (const [rule, breakIt, repair] of damage) {
    await breakIt();
    assert.ok((await checkIntegrity()).problems.some((item) => item.rule === rule), rule);
    await repair();
  }
  const folders = (await readdir(config.evidenceDir, { recursive: true, withFileTypes: true })).filter((item) => item.isFile());
  await writeFile(path.join(folders[0].parentPath, folders[0].name), 'damaged');
  await rm(path.join(folders[1].parentPath, folders[1].name));
  assert.deepEqual((await checkIntegrity({ files: true })).problems.map((item) => item.rule), ['PROOF_FILE', 'PROOF_FILE']);
});

test('the health page shows the state, and only a Super Admin can release a restored copy', async () => {
  await holdAfterRestore('Restored from a backup');
  const { agent, secret, step } = await signIn(context.app, await makeUser('super_admin'));
  const page = '/admin/health';
  assert.equal((await postForm(agent, page, `${page}/check`, {})).status, 303);
  const shown = (await agent.get(page)).text;
  assert.match(shown, /This is a restored copy/);
  assert.match(shown, /Notification worker is not running/);
  assert.match((await agent.get('/admin')).text, /Notification worker is not running/);

  const payment = (await signIn(context.app, await makeUser('payment_admin'))).agent;
  assert.equal((await payment.get(page)).status, 200);
  assert.equal((await postForm(payment, page, `${page}/release`, { reason: 'Compared with the bank', code: '000000' })).status, 403);
  const support = (await signIn(context.app, await makeUser('support', (await makeProject()).project._id))).agent;
  assert.equal((await support.get(page)).status, 403);

  assert.equal((await postForm(agent, page, `${page}/release`, { reason: 'Compared with the bank', code: '000000' })).status, 422);
  assert.equal(await outboundHeld(), true);
  const released = await postForm(agent, page, `${page}/release`, { reason: 'Compared with the bank', code: totpCode(secret, Math.max(step + 1, currentStep())) });
  assert.equal(released.status, 303);
  assert.equal(await outboundHeld(), false);
  assert.equal(await AuditLog.countDocuments({ action: 'recovery.release', reason: 'Compared with the bank' }), 2);
});
