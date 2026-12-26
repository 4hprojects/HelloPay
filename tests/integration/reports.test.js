import { createViaApi, makeCheckout, makeUser, paymentBody, signIn, startApp, stopApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { recordTransaction, voidTransaction } from '../../src/modules/capacity/capacity.service.js';
import { toManilaInput } from '../../src/modules/capacity/period.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { buildCsv, buildReport, readFilters } from '../../src/modules/reports/report.service.js';
import { approvePayment, confirmRefund, requestRefund } from '../../src/modules/review/review.service.js';
import { sendProof } from '../helpers/proofs.js';

const context = {};
const ACTOR = { actorType: 'user', actorId: 'admin-test' };
const day = (offset = 0) => toManilaInput(new Date(Date.now() + offset * 86_400_000)).slice(0, 10);
const RANGE = { from: day(-1), to: day() }; // two days, so midnight during the test does not matter
const GLOBAL = { roles: [{ role: 'super_admin' }] };
const input = async (payment, extra) => ({ paymentId: payment._id, version: (await Payment.findById(payment._id)).version, reason: 'Checked in the bank app', codeConfirmed: true, ...extra });
const bank = (provider, extra) => recordTransaction(provider, { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true, ...extra }, ACTOR);
let first;
let second;

after(stopApp);
before(async () => {
  context.app = await startApp();
  first = await sendProof(context.app, { provider: 'maribank' });
  await approvePayment(await input(first.payment, { creditId: (await bank('maribank', { reference: 'REF 0001' }))._id }), ACTOR);
  const refund = await requestRefund(await input(first.payment, { amountMinor: 9_900, destination: 'GCash 9876' }), ACTOR);
  const transfer = await bank('maribank', { direction: 'out', amountMinor: 9_900 });
  await confirmRefund(await input(first.payment, { refundId: refund._id, transferId: transfer._id }), ACTOR);
  second = await sendProof(context.app, { provider: 'cimb', checkout: await makeCheckout(context.app, { description: '=HYPERLINK("http://evil.example")' }) });
  await approvePayment(await input(second.payment, { creditId: (await bank('cimb'))._id }), ACTOR);
  await PaymentMethod.create({ provider: 'paypal', currency: 'USD', displayName: 'PayPal', payeeName: 'HelloPay Test Payee', projectIds: [second.project._id] });
  await createViaApi(context.app, second.key, paymentBody({ amountMinor: 5_000, currency: 'USD' }));
  await bank('cimb', { amountMinor: 70_000, note: '@note' });
  const wrong = await bank('cimb', { amountMinor: 1_000_000 });
  await voidTransaction('cimb', wrong._id, { reason: 'Typed twice by mistake', codeConfirmed: true }, ACTOR);
});

const report = async (query = {}, user = GLOBAL) => buildReport(await readFilters({ ...RANGE, ...query }, user));

test('sales, refunds and bank money add up, and currencies stay apart', async () => {
  const { rows, totals, created, bank: money } = await report();
  assert.deepEqual(rows.map((row) => [row.project, row.bank, row.count, row.verifiedMinor, row.refundedMinor]).sort(), [
    [first.project.name, 'MariBank', 1, 109_900, 9_900], [second.project.name, 'CIMB', 1, 109_900, 0],
  ].sort());
  assert.deepEqual(totals, [{ currency: 'PHP', count: 2, verifiedMinor: 219_800, refundedMinor: 9_900 }]);
  assert.deepEqual(created, [{ _id: 'PHP', count: 2, total: 219_800 }, { _id: 'USD', count: 1, total: 5_000 }]);
  assert.deepEqual(money.days.map((item) => [item.bank, item.inCount, item.inMinor, item.outCount, item.outMinor]).sort(), [['CIMB', 2, 179_900, 0, 0], ['MariBank', 1, 109_900, 1, 9_900]], 'removed entries do not count');
  assert.deepEqual(money.unmatched, [{ _id: 'PHP', count: 1, total: 70_000 }]);
});

test('each filter narrows the numbers', async () => {
  assert.deepEqual((await report({ provider: 'cimb' })).rows.map((row) => row.bank), ['CIMB']);
  assert.deepEqual((await report({ project: String(first.project._id) })).rows.map((row) => row.project), [first.project.name]);
  assert.equal((await report({ currency: 'USD' })).rows.length, 0);
  assert.deepEqual((await report({ status: 'partially_refunded' })).created.map((item) => item.count), [1]);
  assert.equal((await report({ from: '2020-01-01', to: '2020-01-31' })).rows.length, 0);
});

test('days follow Manila time, not UTC', async () => {
  const { start, end } = await readFilters({ from: '2027-01-31', to: '2027-01-31' }, GLOBAL);
  assert.deepEqual([start.toISOString(), end.toISOString()], ['2027-01-30T16:00:00.000Z', '2027-01-31T16:00:00.000Z']);
  for (const bad of [{ from: '2027-02-30', to: '2027-03-01' }, { from: '2027-02-02', to: '2027-02-01' }, { from: '2025-01-01', to: '2027-01-01' }, { from: { $gt: '' }, to: 'x' }]) {
    await assert.rejects(readFilters(bad, GLOBAL), (error) => error.status === 422);
  }
});

test('a Project Admin sees and exports only the own project, and no bank numbers', async () => {
  const user = { roles: [{ role: 'project_admin', projectId: first.project._id }] };
  const own = await report({}, user);
  assert.deepEqual(own.rows.map((row) => row.project), [first.project.name]);
  assert.deepEqual([own.bank, own.emails], [null, null]);
  await assert.rejects(readFilters({ ...RANGE, project: String(second.project._id) }, user), (error) => error.status === 404);
  const { text, count } = await buildCsv('payments', await readFilters(RANGE, user));
  assert.equal(count, 1);
  assert.ok(text.includes(first.payment.publicId) && !text.includes(second.payment.publicId));
  await assert.rejects(readFilters(RANGE, user).then((filters) => buildCsv('bank', filters)), (error) => error.status === 403);

  const { agent } = await signIn(context.app, await makeUser('project_admin', first.project._id));
  const page = await agent.get('/admin/reports');
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes(second.project.name));
  assert.equal((await agent.get(`/admin/reports/payments.csv?project=${second.project._id}`)).status, 404);
  assert.equal((await agent.get('/admin/reports/bank.csv')).status, 403);
});

test('files are safe for spreadsheets, hide customers, and are audited', async () => {
  const { agent } = await signIn(context.app, await makeUser('finance_admin'));
  const query = new URLSearchParams(RANGE);
  const file = await agent.get(`/admin/reports/payments.csv?${query}`);
  assert.equal(file.status, 200);
  assert.match(file.headers['content-type'], /^text\/csv/);
  assert.match(file.headers['content-disposition'], /attachment; filename="?hellopay-payments-/);
  assert.ok(file.text.includes(`"'=HYPERLINK(""http://evil.example"")"`));
  assert.ok(file.text.includes('PHP,1099.00,99.00,MariBank'));
  assert.ok(!file.text.includes('runner'), 'no customer details');
  const entries = (await agent.get(`/admin/reports/bank.csv?${query}`)).text;
  assert.ok(entries.includes("'@note") && entries.includes('REF 0001') && entries.includes('Typed twice by mistake'));
  assert.equal((await agent.get(`/admin/reports/refunds.csv?${query}`)).text.trim().split('\r\n').length, 2);
  assert.equal((await agent.get('/admin/reports/users.csv')).status, 404);
  assert.equal((await agent.get('/admin/reports?from=nonsense')).status, 422);
  const log = await AuditLog.findOne({ action: 'report.export', entityId: 'payments' });
  assert.equal(log.after.rows, 3);
  const support = (await signIn(context.app, await makeUser('support', first.project._id))).agent;
  assert.equal((await support.get('/admin/reports')).status, 403);
});
