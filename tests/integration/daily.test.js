// Faster daily work: finding payments and audit entries, bank page suggestions, and codes that are not wasted.
import { createViaApi, makeCheckout, makeUser, paymentBody, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { AuditLog, writeAudit } from '../../src/modules/audit/audit.js';
import { grantRole } from '../../src/modules/auth/auth.service.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';
import { User } from '../../src/modules/auth/user.model.js';
import { BankTransaction, BankUsagePeriod, CheckoutReservation, ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { classifyCredit, findPaymentsFor, recordTransaction } from '../../src/modules/capacity/capacity.service.js';
import { readDays } from '../../src/modules/capacity/period.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { sendProof } from '../helpers/proofs.js';

const context = useApp();
const FINANCE = { actorType: 'user', actorId: 'finance-test' };
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
const record = (extra = {}, provider = 'maribank') =>
  recordTransaction(provider, { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true, ...extra }, FINANCE);
const choose = async (payment, provider = 'maribank') => selectMethod(await Payment.findById(payment._id), (await PaymentMethod.findOne({ provider }))._id);
const idsIn = (html) => [...html.matchAll(/href="\/admin\/payments\/([^"?]+)"/g)].map((match) => match[1]);

beforeEach(async () => {
  for (const model of [ReceivingAccount, BankUsagePeriod, CheckoutReservation, BankTransaction]) {
    await model.collection.deleteMany({}); // past the append-only guard on purpose
  }
});

test('R11: payments are found by payment ID, order ID or the whole email, and paging keeps the search', async () => {
  const email = 'Search.Me@example.test';
  const { payment, key, project } = await makeCheckout(context.app, { customer: { id: 'r', email } });
  const other = await makeCheckout(context.app);
  const { agent } = await signIn(context.app, await makeUser('super_admin'));
  const find = async (query) => idsIn((await agent.get('/admin/payments').query(query)).text);
  for (const q of [payment.publicId, ` ${payment.orderId} `, 'search.me@example.test', email]) {
    assert.deepEqual(await find({ q }), [payment.publicId], q);
  }
  assert.deepEqual(await find({ q: 'search.me@' }), [], 'a part of an email finds nothing');
  assert.deepEqual(await find({ q: payment.orderId.slice(0, -1) }), [], 'a part of an order finds nothing');
  assert.deepEqual(await find({ q: payment.publicId, project: String(other.project._id) }), []);
  assert.equal((await agent.get('/admin/payments?q[$ne]=x')).status, 200, 'an object is ignored');

  for (let index = 0; index < 25; index += 1) {
    await createViaApi(context.app, key, paymentBody({ customer: { id: 'r', email } }));
  }
  const first = await agent.get('/admin/payments').query({ q: email, project: String(project._id) });
  assert.equal(idsIn(first.text).length, 25);
  const older = first.text.match(/href="([^"]+)">Older payments/)[1].replaceAll('&amp;', '&').replaceAll('&#38;', '&');
  assert.deepEqual(idsIn((await agent.get(older)).text), [payment.publicId]);
});

test('R11: a search never leaves the projects of the person, and support cannot search by email', async () => {
  const email = 'shared@example.test';
  const own = await makeCheckout(context.app, { customer: { id: 'r', email } });
  const other = await makeCheckout(context.app, { customer: { id: 'r', email } });
  const { agent: manager } = await signIn(context.app, await makeUser('project_admin', own.project._id));
  const { agent: support } = await signIn(context.app, await makeUser('support', own.project._id));
  const find = async (agent, query) => idsIn((await agent.get('/admin/payments').query(query)).text);
  for (const agent of [manager, support]) {
    assert.deepEqual(await find(agent, { q: other.payment.publicId }), []);
    assert.deepEqual(await find(agent, { q: own.payment.publicId }), [own.payment.publicId]);
    assert.deepEqual(await find(agent, { project: String(other.project._id) }), [own.payment.publicId], 'an unknown project is ignored');
    assert.doesNotMatch((await agent.get('/admin/payments')).text, new RegExp(other.project.name + '<'));
  }
  assert.deepEqual(await find(manager, { q: email }), [own.payment.publicId]);
  assert.deepEqual(await find(support, { q: email }), []);
});

test('R11: day filters use whole Manila days and refuse impossible ones', async () => {
  const { match } = readDays({ from: '2026-12-01', to: '2026-12-01' });
  assert.deepEqual([match.createdAt.$gte.toISOString(), match.createdAt.$lt.toISOString()], ['2026-11-30T16:00:00.000Z', '2026-12-01T16:00:00.000Z']);
  assert.deepEqual(readDays({}).match, {});
  for (const days of [{ from: '2026-02-31' }, { from: '2026-12-02', to: '2026-12-01' }, { to: 'x' }]) {
    assert.ok(readDays(days).error);
  }
  const { payment } = await makeCheckout(context.app);
  await Payment.collection.updateOne({ _id: payment._id }, { $set: { createdAt: new Date('2025-03-05T17:00:00Z') } });
  const { agent } = await signIn(context.app, await makeUser('super_admin'));
  assert.deepEqual(idsIn((await agent.get('/admin/payments?from=2025-03-06&to=2025-03-06')).text), [payment.publicId]);
  assert.deepEqual(idsIn((await agent.get('/admin/payments?from=2025-03-05&to=2025-03-05')).text), []);
  assert.equal((await agent.get('/admin/payments?from=2025-02-31')).status, 422);
  assert.equal((await agent.get('/admin/audit?from=2025-02-31')).status, 422);
});

test('R11: the audit log filters by action, person, item and day, and pages', async () => {
  const user = await makeUser('super_admin');
  const { agent } = await signIn(context.app, user);
  const actor = { actorType: 'user', actorId: String(user._id) };
  for (let index = 0; index < 101; index += 1) {
    await writeAudit({ ...actor, action: 'test.filter', entityType: 'thing', entityId: `thing-${index}`, reason: `entry number ${index}.` });
  }
  await writeAudit({ actorType: 'system', actorId: 'other', action: 'test.filter', entityType: 'thing', entityId: 'thing-0', reason: 'made by the system' });
  const reasons = async (path) => {
    const page = await agent.get(path.replaceAll('&amp;', '&').replaceAll('&#38;', '&'));
    assert.equal(page.status, 200);
    return { page, found: [...page.text.matchAll(/entry number (\d+)\./g)].map((match) => Number(match[1])) };
  };
  const mine = `/admin/audit?action=test.filter&person=${user._id}`;
  const first = await reasons(mine);
  assert.equal(first.found.length, 100);
  assert.doesNotMatch(first.page.text, /made by the system/);
  assert.deepEqual((await reasons(first.page.text.match(/href="([^"]+)">Older entries/)[1])).found, [0]);
  const item = await reasons('/admin/audit?item=thing-0');
  assert.deepEqual(item.found, [0]);
  assert.match(item.page.text, /made by the system/);
  assert.match(item.page.text, /href="\/admin\/audit\?item=thing-0"/, 'an item links to its own history');
  assert.deepEqual((await reasons(`${mine}&to=2020-01-01`)).found, []);
});

test('R14: money to explain suggests unpaid payments of the same bank and amount, and never matches alone', async () => {
  const wanted = await sendProof(context.app);
  const waiting = await makeCheckout(context.app);
  await choose(waiting.payment);
  const elsewhere = await makeCheckout(context.app);
  await choose(elsewhere.payment, 'cimb');
  const different = await makeCheckout(context.app, { amountMinor: 109_800 });
  await choose(different.payment);
  const credit = await record({ reference: wanted.reference });
  const found = await findPaymentsFor(credit);
  assert.deepEqual(found.map((item) => item.publicId), [waiting.payment.publicId, wanted.payment.publicId]);
  assert.deepEqual(found.map((item) => item.reference === null), [true, false]);
  assert.equal((await BankTransaction.findById(credit._id)).classification, 'unknown', 'only a list');
  assert.deepEqual(await findPaymentsFor({ ...credit.toObject(), receiptAt: minutesAgo(60) }), [], 'money that came before the checkout');

  const owner = await makeUser('super_admin');
  await grantRole(owner.email, 'finance_admin');
  const { agent } = await signIn(context.app, owner);
  const page = '/admin/limits/maribank';
  const text = (await agent.get(page)).text;
  assert.match(text, new RegExp(`Match<span class="visually-hidden"> this money to ${wanted.payment.publicId}`));
  assert.ok(text.indexOf('Money to explain') < text.indexOf('Record money in or out') && text.indexOf('Confirm the bank check') < text.indexOf('This month ('), 'daily work comes first');
  const matched = await postForm(agent, page, `${page}/transactions/${credit._id}/classify`, { classification: 'checkout', paymentId: wanted.payment.publicId });
  assert.equal(matched.status, 303);
  assert.notEqual((await Payment.findById(wanted.payment._id)).state, 'verified', 'matching does not verify');
  const second = await record();
  assert.deepEqual((await findPaymentsFor(second)).map((item) => item.publicId), [waiting.payment.publicId], 'a payment with money is not offered again');
});

test('R14: bank settings are on their own page for people who may change them', async () => {
  await makeCheckout(context.app);
  const { agent: owner } = await signIn(context.app, await makeUser('super_admin'));
  const { agent: finance } = await signIn(context.app, await makeUser('finance_admin'));
  assert.match((await owner.get('/admin/limits/maribank')).text, /href="\/admin\/limits\/maribank\/settings"/);
  assert.doesNotMatch((await finance.get('/admin/limits/maribank')).text, /maribank\/settings/);
  assert.equal((await finance.get('/admin/limits/maribank/settings')).status, 403);
  const page = '/admin/limits/maribank/settings';
  const wrong = await postForm(owner, page, page, { version: 1, cap: '900,000.00', buffer: '10000', staleHours: '12', reason: 'Try a limit that is too high' });
  assert.equal(wrong.status, 422);
  assert.match(wrong.text, /value="900,000\.00"/, 'the typed values stay');
});

test('R14: a form that fails for another reason does not use up the code', async () => {
  const item = await makeCheckout(context.app);
  await choose(item.payment);
  const credit = await record();
  await classifyCredit('maribank', credit._id, { classification: 'external', note: '' }, FINANCE);
  const owner = await makeUser('super_admin');
  await grantRole(owner.email, 'finance_admin');
  const { agent, secret } = await signIn(context.app, owner);
  await User.collection.updateOne({ _id: owner._id }, { $set: { 'mfa.lastStep': 0 } });
  const code = totpCode(secret, currentStep());
  const page = `/admin/limits/maribank/transactions/${credit._id}/remove`;
  const short = await postForm(agent, page, page, { reason: 'short', code });
  assert.equal(short.status, 422);
  assert.equal((await User.findById(owner._id)).mfa.lastStep, 0, 'the code is still unused');
  assert.equal((await postForm(agent, page, page, { reason: 'Typed the wrong amount', code })).status, 303, 'the same code works after the fix');
  assert.ok((await User.findById(owner._id)).mfa.lastStep > 0);
  const again = await record();
  const next = page.replace(String(credit._id), String(again._id));
  assert.equal((await postForm(agent, next, next, { reason: 'Typed the wrong amount', code })).status, 422, 'a used code is refused');
  assert.equal(await AuditLog.countDocuments({ action: 'capacity.void' }), 1, 'only one entry was removed');
});
