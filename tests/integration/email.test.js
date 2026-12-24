import { makeCheckout, makeProject, makeUser, paymentBody, createViaApi, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { recordTransaction } from '../../src/modules/capacity/capacity.service.js';
import { EmailEvent, EmailMessage, EmailUsage } from '../../src/modules/email/email.model.js';
import { openEmail } from '../../src/modules/email/email.outbox.js';
import { attemptEmail, claimEmail, emailHealth, KEY_LIFE_MS, LEASE_MS, recheckUsage, refreshUsage, retryEmail, sendNextEmail } from '../../src/modules/email/email.service.js';
import { createMockProvider, mockEventSecret, MockSend, providerError, signEvent } from '../../src/modules/email/mock-provider.js';
import { TransactionAllocation } from '../../src/modules/payments/allocation.model.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { transition } from '../../src/modules/payments/payment.service.js';
import { approvePayment, confirmRefund, rejectPayment, reopenPayment, requestCorrection, requestRefund } from '../../src/modules/review/review.service.js';
import { WebhookDelivery } from '../../src/modules/webhooks/webhook.model.js';
import { configureWebhook } from '../../src/modules/webhooks/webhook.service.js';
import { sendProof } from '../helpers/proofs.js';

const context = useApp();
const ACTOR = { actorType: 'user', actorId: 'admin-test' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOON = new Date('2027-03-10T12:00:00Z');
const at = (ms, from = NOON) => new Date(from.getTime() + ms);

beforeEach(async () => {
  for (const model of [EmailMessage, EmailUsage, EmailEvent, MockSend, WebhookDelivery]) {
    await model.collection.deleteMany({});
  }
});

const outsideSends = (count, when = NOON) => MockSend.create({ _id: `other-${Math.random()}`, bodyHash: 'x', count, at: when });
const ourSends = () => MockSend.countDocuments({ key: { $ne: null } });
const states = async () => Object.fromEntries((await EmailMessage.aggregate([{ $group: { _id: '$state', count: { $sum: 1 } } }])).map((row) => [row._id, row.count]));
const only = () => EmailMessage.findOne().sort({ _id: 1 });

/** Queue `count` true emails due from the start, without the slow steps of a real approval. */
async function queueEmails(count, now = NOON) {
  const { project, key } = await makeProject();
  const { body } = await createViaApi(context.app, key);
  const payment = await Payment.findOneAndUpdate({ publicId: body.paymentId }, { state: 'verified' }, { returnDocument: 'after' });
  const rows = Array.from({ length: count }, (_, index) => ({
    eventId: `${payment.publicId}-${index}`, purpose: 'verified', templateVersion: 1, paymentId: payment._id, projectId: project._id, publicId: payment.publicId,
    stateVersion: 1, to: `customer${index}@example.test`, subject: 'Payment verified', contentSealed: content, dueAt: now,
  }));
  await EmailMessage.insertMany(rows);
  return payment;
}
const { encrypt } = await import('../../src/lib/crypto.js');
const content = encrypt(JSON.stringify({ subject: 'Payment verified', html: '<p>Hi</p>', text: 'Hi', replyTo: null }), 'email.content');

/** Work like several notification workers until nothing more can go out at `now`. */
async function drain(provider, now, workers = 1) {
  await Promise.all(Array.from({ length: workers }, async () => {
    for (let result = ''; !['idle', 'blocked', 'usage'].includes(result);) {
      result = await sendNextEmail(provider, now);
    }
  }));
}

const input = async (payment, extra) => {
  const { _id, version } = await Payment.findById(payment._id);
  return { paymentId: _id, version, reason: 'The photo is too dark to read', codeConfirmed: true, ...extra };
};
const bank = (extra) => recordTransaction('maribank', { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true, ...extra }, ACTOR);
const approve = async (payment) => approvePayment(await input(payment, { creditId: (await bank())._id }), ACTOR);

test('T19: 125 approvals tell the project 125 times; 100 emails go out and 25 wait for the reset', async () => {
  const { project, key } = await makeProject();
  await configureWebhook(project._id, { url: 'http://localhost:4999/events', reason: 'Set up for testing' }, ACTOR);
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let index = 0; index < 25; index += 1) {
      const { body } = await createViaApi(context.app, key, paymentBody());
      let payment = await Payment.findOne({ publicId: body.paymentId });
      await TransactionAllocation.create({ paymentId: payment._id, bankTransactionId: new mongoose.Types.ObjectId(), allocatedMinor: 109_900, currency: 'PHP', approvedBy: 'test' });
      for (const state of ['proof_submitted', 'pending_manual_verification', 'verified']) {
        payment = await transition(payment, state, { actor: ACTOR });
      }
    }
  }));
  assert.equal(await WebhookDelivery.countDocuments({ type: 'payment.verified' }), 125);
  assert.deepEqual(await states(), { queued: 125 });

  const now = new Date();
  const provider = createMockProvider({ enforce: false }); // would show an overrun
  await drain(provider, now, 4);
  assert.equal(await ourSends(), 100);
  assert.deepEqual(await states(), { accepted: 100, waiting_quota: 25 });
  assert.equal(await Payment.countDocuments({ projectId: project._id, state: 'verified' }), 125, 'waiting for email never changes a payment');
  const { blocked, waiting } = await emailHealth(now);
  assert.equal(waiting, 25);
  assert.equal((await emailHealth(now)).daily.used, 100, 'the page counts sends that the last report could not know');
  assert.ok(['DAILY', 'SETTLING'].includes(blocked.reason));

  // Nothing is lost while waiting, and nothing goes out before the provider's own reset.
  const reset = (await EmailUsage.findOne()).daily.resetsAt;
  for (const early of [at(2 * MINUTE, now), at(-1, reset)].filter((time) => time < reset)) {
    await drain(provider, early, 2);
  }
  assert.equal(await ourSends(), 100);
  await drain(provider, at(1000, reset), 4);
  assert.equal(await ourSends(), 125);
  assert.deepEqual(await states(), { accepted: 125 });
});

test('T20: with 3 left this month only 3 go out, even though the day has room', async () => {
  await outsideSends(2997, new Date('2027-03-02T00:00:00Z'));
  await queueEmails(8);
  const provider = createMockProvider({ enforce: false });
  await drain(provider, NOON, 3);
  assert.equal(await ourSends(), 3);
  await drain(provider, at(2 * MINUTE), 3);
  const { blocked } = await emailHealth(at(2 * MINUTE));
  assert.deepEqual([blocked.reason, blocked.until.toISOString()], ['MONTHLY', '2027-04-01T00:00:00.000Z']);
  await drain(provider, at(26 * HOUR), 1);
  assert.equal(await ourSends(), 3, 'a new day does not help');
  await drain(provider, new Date('2027-04-01T00:00:01Z'));
  assert.equal(await ourSends(), 8);
});

test('T21: parallel workers and other projects share one limit', async () => {
  await outsideSends(60);
  await queueEmails(60);
  const provider = createMockProvider({ enforce: false });
  await drain(provider, NOON, 6);
  assert.equal(await ourSends(), 40);

  // Other projects keep sending: the next report shows it, and HelloPay stays stopped.
  await EmailMessage.collection.deleteMany({});
  await MockSend.collection.deleteMany({});
  await EmailUsage.collection.deleteMany({});
  await queueEmails(30);
  await outsideSends(80);
  for (let sent = 0; sent < 5; sent += 1) {
    assert.equal(await sendNextEmail(provider, NOON), 'accepted');
  }
  await outsideSends(15, at(30_000));
  await drain(provider, at(3 * MINUTE), 3);
  assert.equal(await ourSends(), 5);
  assert.equal((await emailHealth(at(3 * MINUTE))).blocked.reason, 'DAILY');
});

test('T21: two workers that pick different emails cannot both take the last send', async () => {
  const provider = createMockProvider();
  await outsideSends(99);
  await queueEmails(2);
  const [first] = await EmailMessage.find().sort({ _id: 1 });
  for (let round = 0; round < 15; round += 1) {
    await EmailMessage.updateMany({}, { state: 'queued', lease: null, dueAt: NOON, permit: { state: 'none' } });
    await EmailMessage.updateOne({ _id: first._id }, { dueAt: at(1) }); // only the later worker sees this one
    await EmailUsage.collection.deleteMany({});
    await refreshUsage(provider, NOON);
    const claims = await Promise.all([claimEmail(NOON), claimEmail(at(1))]);
    assert.equal(claims.filter((claim) => claim.email).length, 1);
  }
});

test('T21: without a clear usage answer nothing is sent', async () => {
  await queueEmails(1);
  const good = createMockProvider();
  const report = await good.usage(NOON);
  const broken = [
    async () => { throw new Error('timeout'); },
    async () => ({}),
    async () => ({ emails: { ...report.emails, daily: { ...report.emails.daily, used: 'many' } } }),
    async () => ({ emails: { ...report.emails, monthly: { ...report.emails.monthly, limit: null } } }),
    async () => ({ emails: { ...report.emails, daily: { ...report.emails.daily, resets_at: NOON.toISOString() } } }),
  ];
  let now = NOON;
  for (const usage of broken) {
    assert.equal(await sendNextEmail({ ...good, usage: async () => usage() }, now), 'usage');
    assert.equal((await emailHealth(now)).blocked.reason, 'USAGE_UNKNOWN');
    now = at(2 * MINUTE, now);
  }
  assert.equal(await ourSends(), 0);
  assert.equal(await sendNextEmail(good, now), 'accepted');
  // A paid plan reports no daily limit. Our own cap of 100 still holds.
  await outsideSends(99, now);
  await queueEmails(1, now);
  await drain(createMockProvider({ daily: null, enforce: false }), at(3 * MINUTE, now));
  assert.equal(await ourSends(), 1);
});

test('T22: a quota refusal waits for the reset without asking again', async () => {
  await queueEmails(3);
  const real = createMockProvider();
  let calls = 0;
  const full = { usage: real.usage, send: async () => { calls += 1; throw providerError(429, 'daily_quota_exceeded'); } };
  await drain(full, NOON);
  for (let hour = 1; hour < 12; hour += 1) {
    await drain(full, at(hour * HOUR));
  }
  assert.equal(calls, 1);
  const email = await only();
  assert.deepEqual([email.state, email.attempts, email.permit.state], ['waiting_quota', 0, 'none']);
  await drain(real, new Date('2027-03-11T00:00:01Z'));
  assert.deepEqual(await states(), { accepted: 3 });
});

test('T23: a lost answer or a stopped worker never sends twice', async () => {
  await queueEmails(1);
  const real = createMockProvider();
  const lost = { usage: real.usage, send: async (...args) => { await real.send(...args); throw Object.assign(new Error(), { name: 'TimeoutError' }); } };
  assert.equal(await sendNextEmail(lost, NOON), 'queued');
  assert.equal((await only()).permit.state, 'held', 'it may have been sent, so it still counts');
  assert.equal(await sendNextEmail(real, at(MINUTE)), 'accepted');
  assert.equal(await ourSends(), 1);

  // The worker stops right after sending.
  await queueEmails(1);
  const { email } = await claimEmail(at(MINUTE));
  assert.equal((await Promise.all([claimEmail(at(MINUTE)), claimEmail(at(MINUTE))])).filter((claim) => claim.email).length, 0);
  await attemptEmail({ ...email.toObject(), lease: 'gone' }, real, at(MINUTE));
  assert.equal((await EmailMessage.findById(email._id)).state, 'sending');
  assert.equal(await sendNextEmail(real, at(MINUTE + LEASE_MS + 1000)), 'accepted');
  assert.equal(await ourSends(), 2);
});

test('T23: after the provider forgets the key, an unclear email waits for a person', async () => {
  await queueEmails(1);
  const real = createMockProvider();
  const down = { usage: real.usage, send: async () => { throw providerError(503, 'internal_server_error'); } };
  assert.equal(await sendNextEmail(down, NOON), 'queued');
  assert.equal(await sendNextEmail(real, at(KEY_LIFE_MS + MINUTE)), 'failed');
  const email = await only();
  assert.deepEqual([email.errorCode, email.permit.state], ['OUTCOME_UNKNOWN', 'used']);
  assert.equal(await ourSends(), 0);
  await retryEmail(email._id, ACTOR);
  await assert.rejects(retryEmail(email._id, ACTOR), /Only a failed email/);
  await drain(real, at(KEY_LIFE_MS + 3 * MINUTE));
  await EmailMessage.updateMany({}, { dueAt: NOON });
  await drain(real, at(KEY_LIFE_MS + 5 * MINUTE));
  assert.equal(await ourSends(), 1);
  assert.equal(await AuditLog.countDocuments({ action: 'email.retry', entityId: String(email._id) }), 1);
});

test('a bad address fails alone; a bad key pauses the account and burns no tries', async () => {
  await queueEmails(3);
  const real = createMockProvider();
  let calls = 0;
  const refusing = (error) => ({ usage: real.usage, send: async () => { calls += 1; throw error; } });
  assert.equal(await sendNextEmail(refusing(providerError(422, 'invalid_parameter')), NOON), 'failed');
  await drain(refusing(providerError(403, 'suspended_api_key')), NOON);
  assert.equal(calls, 2);
  assert.deepEqual(await states(), { failed: 1, waiting_quota: 2 });
  assert.equal((await emailHealth(NOON)).blocked.reason, 'ACCOUNT');
  assert.equal(await EmailMessage.countDocuments({ 'permit.state': { $ne: 'none' } }), 0);
  await recheckUsage(ACTOR);
  await drain(real, NOON);
  assert.deepEqual(await states(), { failed: 1, accepted: 2 });
});

test('important changes email the customer; other changes do not', async () => {
  const { payment } = await makeCheckout(context.app);
  await sendProof(context.app, { checkout: { payment } });
  assert.equal(await EmailMessage.countDocuments(), 0);
  await requestCorrection(await input(payment), ACTOR);
  const correction = await only();
  assert.equal(correction.to, 'runner@example.test');
  const { text, html, replyTo } = openEmail(correction);
  assert.match(text, /The photo is too dark to read/);
  assert.match(text, /PHP 1,099\.00/);
  assert.match(html, /http:\/\/localhost:4100\/checkout\/[\w-]{43}"/);
  assert.equal(replyTo, 'help@example.test');
  const stored = JSON.stringify(await EmailMessage.collection.find().toArray());
  assert.doesNotMatch(stored, /checkout\/|too dark/, 'the private link and the message are stored encrypted');

  await sendProof(context.app, { checkout: { payment } });
  await approve(payment);
  for (const [amountMinor, total] of [[9_900, null], [100_000, 'PHP 1,099.00']]) {
    const refund = await requestRefund(await input(payment, { amountMinor, destination: 'GCash 9876' }), ACTOR);
    const transfer = await bank({ direction: 'out', amountMinor });
    await confirmRefund(await input(payment, { refundId: refund._id, transferId: transfer._id }), ACTOR);
    const last = openEmail(await EmailMessage.findOne().sort({ _id: -1 }));
    assert.match(last.text, amountMinor === 9_900 ? /Partly refunded[\s\S]*This refund: PHP 99\.00/ : /This refund: PHP 1,000\.00/);
    assert.equal(/Refunded in total: (.*)/.exec(last.text)?.[1] ?? null, total);
  }
  assert.deepEqual((await EmailMessage.find().sort({ _id: 1 })).map((email) => email.purpose), ['correction', 'verified', 'refund', 'refund']);
});

test('text from projects and staff cannot add markup to an email', async () => {
  const { payment } = await makeCheckout(context.app, { description: '<img src=x onerror=alert(1)>' });
  await sendProof(context.app, { checkout: { payment } });
  await requestCorrection(await input(payment, { reason: '<a href="https://evil.example">Pay here</a> please' }), ACTOR);
  const { html } = openEmail(await only());
  assert.doesNotMatch(html, /<img|evil\.example">/);
  assert.match(html, /&lt;a href/);
});

test('an email that is no longer true is kept back, with a record', async () => {
  const { payment } = await makeCheckout(context.app);
  await sendProof(context.app, { checkout: { payment } });
  await rejectPayment(await input(payment), ACTOR);
  await reopenPayment(await input(payment), ACTOR);
  await approve(payment);
  await drain(createMockProvider(), new Date());
  const emails = await EmailMessage.find().sort({ _id: 1 });
  assert.deepEqual(emails.map((email) => [email.purpose, email.state, email.errorCode]), [['rejected', 'suppressed', 'NO_LONGER_TRUE'], ['verified', 'accepted', null]]);
  assert.equal(await AuditLog.countDocuments({ action: 'email.suppressed', entityId: String(emails[0]._id) }), 1);
});

test('a payment change and its email are stored together or not at all', async () => {
  const { payment } = await makeCheckout(context.app);
  await sendProof(context.app, { checkout: { payment } });
  const { state, version } = await Payment.findById(payment._id);
  const failing = mock.method(EmailMessage, 'create', async () => { throw new Error('disk full'); });
  await assert.rejects(requestCorrection(await input(payment), ACTOR), /disk full/);
  failing.mock.restore();
  const unaudited = mock.method(AuditLog, 'create', async () => { throw new Error('audit down'); });
  await assert.rejects(requestCorrection(await input(payment), ACTOR), /audit down/);
  unaudited.mock.restore();
  const same = await Payment.findById(payment._id);
  assert.deepEqual([same.state, same.version, await EmailMessage.countDocuments()], [state, version, 0]);
});

function report(type, email, { id = `msg_${Math.random()}`, data = {}, secret = mockEventSecret(), age = 0, change = (text) => text } = {}) {
  const body = JSON.stringify({ type, data: { email_id: 'provider-id', tags: { hellopay_email: `${email._id}-${email.round}` }, ...data } });
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  return request(context.app).post('/webhooks/email').set({ 'Content-Type': 'application/json', 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,old ${signEvent(secret, id, timestamp, body)}` }).send(change(body));
}
const stateOf = async (email) => (await EmailMessage.findById(email._id)).state;

test('delivery reports need a valid signature, apply once, and work in any order', async () => {
  await queueEmails(1);
  await sendNextEmail(createMockProvider(), NOON);
  const email = await only();
  assert.equal((await report('email.delivered', email, { secret: 'whsec_Z3Vlc3M=' })).status, 401);
  assert.equal((await report('email.delivered', email, { age: 400 })).status, 401);
  assert.equal((await report('email.delivered', email, { change: (text) => text.replace('delivered', 'bounced') })).status, 401);
  assert.equal(await stateOf(email), 'accepted', 'accepted is not delivered');

  assert.equal((await report('email.delivered', email, { id: 'msg_1' })).status, 204);
  assert.equal((await report('email.delivered', email, { id: 'msg_1' })).status, 204);
  assert.equal(await EmailEvent.countDocuments(), 1);
  await report('email.sent', email);
  assert.equal(await stateOf(email), 'delivered');
  await report('email.complained', email);
  assert.ok((await only()).complainedAt);
  await report('email.bounced', email, { data: { bounce: { type: 'Permanent' } } });
  await report('email.delivered', email);
  assert.equal(await stateOf(email), 'bounced', 'a bounce is final');

  const before = await EmailEvent.countDocuments();
  assert.equal((await report('email.delivered', { _id: new mongoose.Types.ObjectId(), round: 1 })).status, 204);
  assert.equal((await report('email.delivered', email, { data: { tags: { category: 'another_project' } } })).status, 204);
  assert.equal(await EmailEvent.countDocuments(), before, 'reports about other projects are not stored');
});

test('a report settles a send without an answer, and a later quota drop goes back to the queue', async () => {
  await queueEmails(2);
  const real = createMockProvider();
  const lost = { usage: real.usage, send: async (...args) => { await real.send(...args); throw new Error('dropped'); } };
  await sendNextEmail(lost, NOON);
  await sendNextEmail(real, NOON);
  const [first, second] = await EmailMessage.find().sort({ _id: 1 });
  await report('email.delivered', first);
  const settled = await EmailMessage.findById(first._id);
  assert.deepEqual([settled.state, settled.permit.state], ['delivered', 'used']);
  await report('email.failed', second, { data: { failed: { reason: 'reached_daily_quota' } } });
  const dropped = await EmailMessage.findById(second._id);
  assert.deepEqual([dropped.state, dropped.round, dropped.permit.state], ['waiting_quota', 2, 'none']);
  await report('email.delivered', second);
  assert.equal(await stateOf(second), 'waiting_quota', 'a report about the earlier send is ignored');
});

test('an older usage answer never replaces a newer one', async () => {
  const provider = createMockProvider();
  await outsideSends(50);
  await refreshUsage(provider, at(MINUTE));
  await refreshUsage({ ...provider, usage: async () => ({ emails: { daily: { used: 0, limit: 100, resets_at: '2027-03-11T00:00:00Z' }, monthly: { used: 0, limit: 3000, resets_at: '2027-04-01T00:00:00Z' } } }) }, NOON);
  assert.equal((await EmailUsage.findOne()).daily.used, 50);
});

test('admins see emails without the private link and can send a failed one again; other roles cannot', async () => {
  const { payment } = await makeCheckout(context.app);
  await sendProof(context.app, { checkout: { payment } });
  await requestCorrection(await input(payment), ACTOR);
  const { _id } = await only();
  await EmailMessage.updateOne({ _id }, { state: 'failed', errorCode: 'OUTCOME_UNKNOWN' });
  const { agent } = await signIn(context.app, await makeUser('payment_admin'));
  assert.match((await agent.get('/admin')).text, /1 email failed/);
  assert.match((await agent.get('/admin/emails')).text, /r\*\*\*@example\.test/);
  const token = /checkout\/([\w-]{43})/.exec(openEmail(await only()).text)[1];
  for (const path of [`/admin/emails/${_id}`, `/admin/emails/${_id}/preview`, `/admin/payments/${payment.publicId}`]) {
    const page = await agent.get(path);
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes(token), path);
  }
  assert.match((await agent.get(`/admin/emails/${_id}/preview`)).headers['content-security-policy'], /default-src 'none'.*sandbox/);
  assert.equal((await postForm(agent, `/admin/emails/${_id}`, `/admin/emails/${_id}/retry`, {})).status, 303);
  assert.equal(await stateOf({ _id }), 'queued');
  assert.equal((await agent.get('/admin/emails/nonsense')).status, 404);
  const finance = (await signIn(context.app, await makeUser('finance_admin'))).agent;
  assert.equal((await finance.get('/admin/emails')).status, 403);
  assert.equal((await finance.get(`/admin/emails/${_id}`)).status, 403);
  assert.equal((await postForm(finance, '/admin', `/admin/emails/${_id}/retry`, {})).status, 403);
  assert.equal((await postForm(finance, '/admin', '/admin/emails/recheck', {})).status, 403);
});
