import { makeProject, makeUser, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { BankTransaction, BankUsagePeriod, CheckoutReservation, ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { reconcile, recordTransaction, voidTransaction } from '../../src/modules/capacity/capacity.service.js';
import { nextPeriodStart, periodKeyOf, periodStart } from '../../src/modules/capacity/period.js';
import { MonthClosing } from '../../src/modules/reports/month.model.js';
import { changesAfterClosing, closeMonth, closingsOf, listMonths } from '../../src/modules/reports/month.service.js';

const context = useApp();
const ACTOR = { actorType: 'user', actorId: 'finance-test' };
const THIS = periodKeyOf(new Date());
const LAST = periodKeyOf(new Date(periodStart(THIS) - 1));
const inLast = (day) => new Date(periodStart(LAST).getTime() + day * 86_400_000);
const end = new Date(nextPeriodStart(LAST) - 1);
const entry = (amountMinor, receiptAt, extra) => recordTransaction('maribank', { direction: 'in', amountMinor, receiptAt, reference: '', note: '', classification: 'external', confirmedDistinct: true, ...extra }, ACTOR);
const check = (total) => reconcile('maribank', { coveredThrough: end, statementGrossMinor: total }, ACTOR);
const list = async () => (await listMonths()).map(({ month, closing, changed, unchecked }) => [month, closing?.revision ?? 0, changed, unchecked]);

beforeEach(async () => {
  for (const model of [ReceivingAccount, BankUsagePeriod, CheckoutReservation, BankTransaction, MonthClosing]) {
    await model.collection.deleteMany({});
  }
});

test('R09: a month closes only when it is over and every bank in use is checked to its end', async () => {
  await entry(500_000, inLast(3));
  await entry(20_000, inLast(4), { direction: 'out' });
  await entry(70_000, inLast(5), { classification: 'unknown' });
  for (const month of [THIS, '2099-01', '2026-13', '', null, { $gt: '' }]) {
    await assert.rejects(closeMonth(month, {}, ACTOR), { code: 'MONTH_NOT_FINISHED' });
  }
  await assert.rejects(closeMonth(LAST, {}, ACTOR), { code: 'BANK_NOT_CHECKED' });
  assert.deepEqual(await list(), [[LAST, 0, false, ['MariBank']]]);
  await check(570_000);
  const closing = await closeMonth(LAST, {}, ACTOR);
  assert.deepEqual(closing.toObject().banks.map(({ bank, inCount, inMinor, outCount, outMinor }) => [bank, inCount, inMinor, outCount, outMinor]), [['MariBank', 2, 570_000, 1, 20_000]]);
  assert.deepEqual([closing.unexplainedCount, closing.unexplainedMinor], [1, 70_000]);
  assert.deepEqual(await list(), [[LAST, 1, false, []]]);
  await assert.rejects(closeMonth(LAST, {}, ACTOR), { code: 'ALREADY_CLOSED' });
  await assert.rejects(MonthClosing.updateOne({ _id: closing._id }, { note: 'x' }), /append-only/);
  assert.equal(await AuditLog.countDocuments({ action: 'month.close' }), 1);
});

test('R09: a later correction shows as a change, and closing again keeps the first copy', async () => {
  const wrong = await entry(500_000, inLast(3));
  await check(500_000);
  await closeMonth(LAST, {}, ACTOR);
  await voidTransaction('maribank', wrong._id, { reason: 'Typed the wrong amount', codeConfirmed: true }, ACTOR);
  await entry(550_000, inLast(3));
  assert.deepEqual(await list(), [[LAST, 1, true, ['MariBank']]]);
  await assert.rejects(closeMonth(LAST, { note: 'Corrected amount' }, ACTOR), { code: 'BANK_NOT_CHECKED' });
  await check(550_000);
  await assert.rejects(closeMonth(LAST, {}, ACTOR), { code: 'REASON_REQUIRED' });
  await closeMonth(LAST, { note: 'Corrected amount' }, ACTOR);
  const closings = await closingsOf(LAST);
  assert.deepEqual(closings.map((item) => [item.revision, item.banks[0].inMinor]), [[2, 550_000], [1, 500_000]]);
  assert.deepEqual((await changesAfterClosing(LAST, closings)).map((item) => [item.amountMinor, Boolean(item.voidedAt)]), [[500_000, true], [550_000, false]]);
  assert.deepEqual(await list(), [[LAST, 2, false, []]]);
});

test('closing at the same moment as a new entry never keeps a copy that misses it silently', async () => {
  await entry(500_000, inLast(3));
  await check(500_000);
  const [closed] = await Promise.allSettled([closeMonth(LAST, {}, ACTOR), entry(1_000, inLast(6))]);
  const [item] = await listMonths();
  assert.ok(closed.status === 'rejected' || item.changed || item.closing.banks[0].inMinor === 501_000);
  const twice = await Promise.allSettled([check(501_000)]);
  assert.equal(twice[0].status, 'fulfilled');
  const both = await Promise.allSettled([1, 2].map(() => closeMonth(LAST, { note: 'Closed by two people' }, ACTOR)));
  assert.equal(both.filter((result) => result.status === 'fulfilled').length, 1);
});

test('finance closes a month on the page, others only look, and project people see nothing', async () => {
  await entry(500_000, inLast(3));
  await check(500_000);
  const { agent: viewer } = await signIn(context.app, await makeUser('payment_admin'));
  assert.doesNotMatch((await viewer.get('/admin/reports/months')).text, /Close month/);
  assert.equal((await postForm(viewer, '/admin/reports/months', '/admin/reports/months', { month: LAST })).status, 403);
  const { agent } = await signIn(context.app, await makeUser('finance_admin'));
  assert.equal((await postForm(agent, '/admin/reports/months', '/admin/reports/months', { month: THIS })).status, 422);
  const done = await postForm(agent, '/admin/reports/months', '/admin/reports/months', { month: LAST, note: '' });
  assert.equal(done.headers.location, `/admin/reports/months/${LAST}`);
  assert.match((await agent.get(done.headers.location)).text, /PHP 5,000\.00/);
  assert.equal((await agent.get('/admin/reports/months/2020-01')).status, 404);
  const { agent: outsider } = await signIn(context.app, await makeUser('project_admin', (await makeProject()).project._id));
  for (const path of ['/admin/reports/months', `/admin/reports/months/${LAST}`]) {
    assert.equal((await outsider.get(path)).status, 403);
  }
  assert.doesNotMatch((await outsider.get('/admin/reports')).text, /Month end/);
});
