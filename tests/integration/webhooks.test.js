import { createViaApi, makeCheckout, makeProject, makeUser, paymentBody, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';
import { createReceiver } from '../../examples/receiver/receiver.js';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { recordTransaction } from '../../src/modules/capacity/capacity.service.js';
import { Payment, PaymentEvent } from '../../src/modules/payments/payment.model.js';
import { expireOverdue } from '../../src/modules/payments/payment.service.js';
import { Project } from '../../src/modules/projects/project.model.js';
import { approvePayment, cancelRefund, confirmRefund, requestCorrection, requestRefund } from '../../src/modules/review/review.service.js';
import { WebhookDelivery } from '../../src/modules/webhooks/webhook.model.js';
import { attemptDelivery, claimDelivery, configureWebhook, LEASE_MS, MAX_ATTEMPTS, OVERDUE_MS, resendDelivery, RETRY_MS, rotateSecret, sign, webhookHealth } from '../../src/modules/webhooks/webhook.service.js';
import { sendProof } from '../helpers/proofs.js';

const context = useApp();
const ACTOR = { actorType: 'user', actorId: 'admin-test' };
const reason = 'Set up for testing';
let server;
let listener; // what the pretend project does with a request

before(async () => {
  server = createServer((req, res) => listener(req, res));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
});
after(() => {
  server.close();
  server.closeAllConnections();
});
beforeEach(async () => {
  listener = (_req, res) => res.writeHead(200).end();
  await WebhookDelivery.collection.deleteMany({});
  await mongoose.connection.db.collection('orders').deleteMany({});
});
const url = () => `http://127.0.0.1:${server.address().port}/events`;
const rows = () => WebhookDelivery.find().sort({ _id: 1 });
const types = async () => (await rows()).map((row) => row.type);

/** Send everything that is due at `now`. */
async function deliverAll(now = new Date()) {
  const results = [];
  for (let next = await claimDelivery([], now); next; next = await claimDelivery([], now)) {
    results.push(await attemptDelivery(next, { now }));
  }
  return results;
}

/** A shop with a real receiver behind HTTP and one saved order that has a HelloPay payment. */
async function openShop() {
  const checkout = await makeCheckout(context.app);
  const secret = await configureWebhook(checkout.project._id, { url: url(), reason }, ACTOR);
  const store = createReceiver({
    client: mongoose.connection.getClient(),
    db: mongoose.connection.db,
    secrets: [secret],
    projectId: checkout.project.slug,
    fetchStatus: async (paymentId) => (await request(context.app).get(`/api/v1/payments/${paymentId}/status`).set('Authorization', `Bearer ${checkout.key}`).expect(200)).body,
  });
  for (const name of ['orders', 'inbox', 'notifications']) {
    await mongoose.connection.db.createCollection(name).catch(() => {});
  }
  await store.saveOrder(checkout.body);
  await store.attachPayment(checkout.body.orderId, checkout.payment.publicId);
  const order = () => store.orders.findOne({ _id: checkout.body.orderId });
  const messages = async () => (await store.notifications.find({ orderId: checkout.body.orderId }).sort({ _id: 1 }).toArray()).map((row) => row.text);
  return { checkout, secret, store, order, messages };
}

async function approve(checkout) {
  const credit = await recordTransaction('maribank', { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true }, ACTOR);
  const { version } = await Payment.findById(checkout.payment._id);
  return approvePayment({ paymentId: checkout.payment._id, version, creditId: credit._id, reason: 'Checked in the bank app', codeConfirmed: true }, ACTOR);
}

test('each announced change queues one event without personal details, and projects without an address get none', async () => {
  const { project, key } = await makeProject();
  await createViaApi(context.app, key);
  assert.equal(await WebhookDelivery.countDocuments(), 0);
  await configureWebhook(project._id, { url: url(), reason }, ACTOR);
  const body = paymentBody();
  const { body: created } = await createViaApi(context.app, key, body, 'same-key-for-both');
  await createViaApi(context.app, key, body, 'same-key-for-both');
  const [row, ...others] = await rows();
  assert.equal(others.length, 0, 'a repeated request is not a second event');
  const payment = await Payment.findOne({ publicId: created.paymentId });
  const event = await PaymentEvent.findOne({ paymentId: payment._id });
  assert.deepEqual(JSON.parse(row.body), {
    eventId: event.eventId, type: 'payment.created', schemaVersion: 1, projectId: project.slug, paymentId: created.paymentId, orderId: body.orderId,
    state: 'awaiting_payment', stateVersion: 1, amountMinor: 109_900, refundedMinor: 0, currency: 'PHP', occurredAt: event.createdAt.toISOString(),
  });
});

test('a change and its event are stored together or not at all', async () => {
  const { checkout } = await openShop();
  await sendProof(context.app, { checkout });
  const before = await Payment.findById(checkout.payment._id);
  const failing = mock.method(WebhookDelivery, 'create', async () => { throw new Error('disk full'); });
  await assert.rejects(approve(checkout), /disk full/);
  failing.mock.restore();
  const unchanged = await Payment.findById(checkout.payment._id);
  assert.deepEqual([unchanged.state, unchanged.version], [before.state, before.version]);

  // The other way round: the change fails after its event was written.
  const queued = await WebhookDelivery.countDocuments();
  const unaudited = mock.method(AuditLog, 'create', async () => { throw new Error('audit down'); });
  const { version } = before;
  await assert.rejects(requestCorrection({ paymentId: before._id, version, reason: 'The photo is too dark to read' }, ACTOR), /audit down/);
  unaudited.mock.restore();
  assert.equal(await WebhookDelivery.countDocuments(), queued, 'no update about a change that did not happen');
});

test('T25: a real receiver applies every update once, whatever the order or number of copies', async () => {
  const { checkout, store, order, messages } = await openShop();
  listener = store.handle;
  await sendProof(context.app, { checkout });
  await approve(checkout);
  assert.deepEqual(await types(), ['payment.submitted', 'payment.verified']);
  // Deliver the newest first.
  await WebhookDelivery.updateOne({ type: 'payment.submitted' }, { dueAt: new Date(Date.now() + 1000) });
  assert.deepEqual(await deliverAll(), ['sent']);
  const verified = await order();
  assert.equal(verified.state, 'verified');
  assert.ok(verified.fulfilledAt);
  assert.deepEqual(await deliverAll(new Date(Date.now() + 2000)), ['sent']);
  assert.deepEqual(await order(), verified, 'the late, older update changes nothing');
  for (const row of await rows()) {
    await resendDelivery(row._id, ACTOR);
  }
  assert.deepEqual(await deliverAll(), ['sent', 'sent']);
  assert.deepEqual(await order(), verified);
  assert.deepEqual(await messages(), ['Your payment is confirmed.']);
  assert.equal(await AuditLog.countDocuments({ action: 'webhook.resend' }), 2);
});

test('T25: parallel copies of one update fulfil the order once', async () => {
  const { checkout, secret, store, order, messages } = await openShop();
  await sendProof(context.app, { checkout });
  await approve(checkout);
  const { body } = await WebhookDelivery.findOne({ type: 'payment.verified' });
  const timestamp = Math.floor(Date.now() / 1000);
  const headers = { 'x-hellopay-timestamp': String(timestamp), 'x-hellopay-signature': sign(secret, timestamp, body) };
  assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => store.receive(Buffer.from(body), headers))), Array(8).fill(200));
  assert.ok((await order()).fulfilledAt);
  assert.equal((await messages()).length, 1);
});

test('T24: forged, changed and old requests are refused, and nothing is stored', async () => {
  const { checkout, secret, store, order } = await openShop();
  const body = JSON.stringify({ eventId: 'forged', type: 'payment.verified', schemaVersion: 1, projectId: checkout.project.slug, paymentId: checkout.payment.publicId, orderId: checkout.body.orderId, state: 'verified', stateVersion: 99, amountMinor: 109_900, currency: 'PHP' });
  const send = (key, text = body, age = 0) => {
    const timestamp = Math.floor(Date.now() / 1000) - age;
    return store.receive(Buffer.from(text), { 'x-hellopay-timestamp': String(timestamp), 'x-hellopay-signature': sign(key, timestamp, body) });
  };
  assert.equal(await send('guess'), 401);
  assert.equal(await send(secret, body.replace('109900', '1')), 401);
  assert.equal(await send(secret, body, 301), 401);
  assert.equal(await store.receive(Buffer.from(body), {}), 401);
  assert.equal(await store.inbox.countDocuments({ _id: 'forged' }), 0);
  assert.equal((await order()).state, 'new');
});

test('the receiver never fulfils an order on another amount or payment', async () => {
  const { checkout, secret, store, order } = await openShop();
  const base = { type: 'payment.verified', schemaVersion: 1, projectId: checkout.project.slug, paymentId: checkout.payment.publicId, orderId: checkout.body.orderId, state: 'verified', stateVersion: 9, amountMinor: 109_900, currency: 'PHP' };
  const send = (change) => {
    const body = JSON.stringify({ ...base, eventId: JSON.stringify([checkout.payment.publicId, change]), ...change });
    const timestamp = Math.floor(Date.now() / 1000);
    return store.receive(Buffer.from(body), { 'x-hellopay-timestamp': String(timestamp), 'x-hellopay-signature': sign(secret, timestamp, body) });
  };
  for (const change of [{ amountMinor: 100 }, { currency: 'USD' }, { paymentId: 'HP-OTHER' }, { orderId: 'missing' }]) {
    assert.equal(await send(change), 200);
  }
  assert.equal(await send({ projectId: 'other-shop' }), 422);
  assert.equal((await order()).fulfilledAt, null);
  const outcomes = (await store.inbox.find({ _id: /^\["/ }).toArray()).map((row) => row.outcome).sort();
  assert.deepEqual(outcomes, ['mismatch', 'mismatch', 'mismatch', 'unknown_order']);
});

test('T26: downtime never touches the approval; polling and retries both recover, once', async () => {
  const { checkout, store, order, messages } = await openShop();
  let status = 503;
  listener = (_req, res) => res.writeHead(status).end();
  await sendProof(context.app, { checkout });
  await approve(checkout);
  assert.deepEqual(await deliverAll(), ['queued', 'queued']);
  assert.equal((await Payment.findById(checkout.payment._id)).state, 'verified');
  const waiting = await WebhookDelivery.findOne({ type: 'payment.verified' });
  assert.equal(waiting.errorCode, 'HTTP_503');
  const wait = waiting.dueAt - waiting.lastAttemptAt;
  assert.ok(wait >= RETRY_MS[0] * 0.8 && wait <= RETRY_MS[0] * 1.2, String(wait));
  assert.deepEqual(await deliverAll(), [], 'not before it is due');

  assert.equal(await store.poll(), 0, 'polling waits a minute first');
  assert.equal(await store.poll(new Date(Date.now() + 61_000)), 1);
  const recovered = await order();
  assert.equal(recovered.state, 'verified');
  assert.ok(recovered.fulfilledAt);
  assert.equal(await store.poll(new Date(Date.now() + 86_400_000)), 0, 'settled orders are not asked for again');

  status = null;
  listener = store.handle;
  assert.deepEqual(await deliverAll(new Date(Date.now() + 60_000)), ['sent', 'sent'], 'signed again with a fresh time');
  assert.deepEqual(await order(), recovered);
  assert.deepEqual(await messages(), ['Your payment is confirmed.']);
});

test('retries end after the last wait, and a refusal is not repeated until an admin sends it again', async () => {
  const { project, key } = await makeProject();
  await configureWebhook(project._id, { url: url(), reason }, ACTOR);
  await createViaApi(context.app, key);
  listener = (_req, res) => res.writeHead(500).end();
  let now = new Date();
  const states = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    states.push(...(await deliverAll(now)));
    now = new Date(now.getTime() + 15 * 3_600_000);
  }
  assert.deepEqual(states, [...Array(MAX_ATTEMPTS - 1).fill('queued'), 'failed']);
  assert.deepEqual(await deliverAll(now), []);
  assert.equal((await webhookHealth()).failed, 1);

  for (const [status, expected] of [[400, 'failed'], [401, 'failed'], [404, 'failed'], [302, 'failed'], [429, 'queued'], [408, 'queued']]) {
    await WebhookDelivery.updateMany({}, { state: 'queued', attempts: 0, dueAt: new Date(0) });
    listener = (_req, res) => res.writeHead(status).end();
    assert.deepEqual(await deliverAll(), [expected], String(status));
    assert.equal((await rows())[0].errorCode, `HTTP_${status}`);
  }
});

test('a removed address or a private one is never sent to', async () => {
  const { project, key } = await makeProject();
  await configureWebhook(project._id, { url: url(), reason }, ACTOR);
  await createViaApi(context.app, key);
  await configureWebhook(project._id, { url: '', reason }, ACTOR);
  let hits = 0;
  listener = (_req, res) => { hits += 1; res.end(); };
  assert.deepEqual(await deliverAll(), ['failed']);
  assert.equal((await rows())[0].errorCode, 'NO_ENDPOINT');
  await configureWebhook(project._id, { url: url(), reason }, ACTOR);
  await Project.updateOne({ _id: project._id }, { 'webhook.url': 'https://10.0.0.5/x' }); // past the form's own check
  await resendDelivery((await rows())[0]._id, ACTOR);
  assert.deepEqual(await deliverAll(), ['failed']);
  assert.equal((await rows())[0].errorCode, 'INVALID_WEBHOOK_URL');
  await resendDelivery((await rows())[0]._id, ACTOR);
  const post = async () => { throw Object.assign(new Error(), { code: 'DESTINATION_BLOCKED' }); };
  assert.equal(await attemptDelivery(await claimDelivery(), { post }), 'failed');
  assert.equal(hits, 0);
});

test('each update has one sender at a time, and a stopped worker returns it to the queue', async () => {
  const { project, key } = await makeProject();
  await configureWebhook(project._id, { url: url(), reason }, ACTOR);
  await createViaApi(context.app, key);
  const claims = await Promise.all(Array.from({ length: 6 }, () => claimDelivery()));
  const [first] = claims.filter(Boolean);
  assert.equal(claims.filter(Boolean).length, 1);
  const later = new Date(Date.now() + LEASE_MS + 1000);
  const second = await claimDelivery([], later);
  assert.equal(second.eventId, first.eventId);
  assert.equal(await attemptDelivery(second, { now: later }), 'sent');
  await attemptDelivery(first, { post: async () => 500 });
  assert.equal((await rows())[0].state, 'sent', 'the worker that lost its lease changes nothing');

  await WebhookDelivery.updateMany({}, { state: 'running', attempts: MAX_ATTEMPTS, dueAt: new Date(0) });
  assert.deepEqual(await deliverAll(), ['failed']);
  assert.equal((await rows())[0].errorCode, 'WORKER_STOPPED');
});

test('a project that is being sent to does not hold up another project', async () => {
  const [slow, quick] = [await makeProject(), await makeProject()];
  for (const { project, key } of [slow, quick]) {
    await configureWebhook(project._id, { url: url(), reason }, ACTOR);
    await createViaApi(context.app, key);
    await createViaApi(context.app, key);
  }
  const first = await claimDelivery();
  assert.equal(String(first.projectId), String(slow.project._id));
  assert.equal(String((await claimDelivery([String(first.projectId)])).projectId), String(quick.project._id));
  assert.equal((await webhookHealth(new Date(Date.now() + OVERDUE_MS + LEASE_MS + 1000))).overdue, 4);
});

test('a replaced secret works next to the new one for a day', async () => {
  const { project, key } = await makeProject();
  const old = await configureWebhook(project._id, { url: url(), reason }, ACTOR);
  assert.equal(await configureWebhook(project._id, { url: `${url()}/moved`, reason }, ACTOR), null, 'a new address keeps the secret');
  const fresh = await rotateSecret(project._id, { reason }, ACTOR);
  await createViaApi(context.app, key);
  let headers;
  listener = (req, res) => { headers = req.headers; res.end(); };
  await deliverAll();
  const { body, eventId } = (await rows())[0];
  const timestamp = headers['x-hellopay-timestamp'];
  assert.deepEqual(headers['x-hellopay-signature'].split(','), [sign(fresh, timestamp, body), sign(old, timestamp, body)]);
  assert.equal(headers['x-hellopay-event-id'], eventId);
  await resendDelivery((await rows())[0]._id, ACTOR);
  await deliverAll(new Date(Date.now() + 25 * 3_600_000));
  assert.equal(headers['x-hellopay-signature'], sign(fresh, headers['x-hellopay-timestamp'], body));
  const stored = JSON.stringify([await Project.findById(project._id).lean(), await AuditLog.find({ projectId: project._id }).lean()]);
  assert.ok(!stored.includes(old) && !stored.includes(fresh), 'secrets are stored only encrypted');
});

test('R10: a partial refund tells the project how much went back', async () => {
  const { checkout } = await openShop();
  await sendProof(context.app, { checkout });
  await approve(checkout);
  const input = async (extra) => ({ paymentId: checkout.payment._id, version: (await Payment.findById(checkout.payment._id)).version, reason: 'Customer asked for it', codeConfirmed: true, ...extra });
  const status = async () => (await request(context.app).get(`/api/v1/payments/${checkout.payment.publicId}/status`).set('Authorization', `Bearer ${checkout.key}`)).body.refundedMinor;
  for (const [amountMinor, total] of [[30_000, 30_000], [10_000, 40_000], [69_900, 109_900]]) {
    const before = await status();
    const refund = await requestRefund(await input({ amountMinor, destination: 'GCash 9876' }), ACTOR);
    assert.equal(await status(), before, 'a planned refund does not count');
    const transfer = await recordTransaction('maribank', { direction: 'out', amountMinor, receiptAt: new Date(), reference: '', note: '', classification: 'external', confirmedDistinct: true }, ACTOR);
    await confirmRefund(await input({ refundId: refund._id, transferId: transfer._id }), ACTOR);
    const last = (await rows()).at(-1);
    assert.deepEqual([last.type, JSON.parse(last.body).refundedMinor], ['payment.refunded', total]);
    assert.equal(await status(), total);
  }
  assert.deepEqual((await rows()).filter((row) => row.type === 'payment.verified').map((row) => JSON.parse(row.body).refundedMinor), [0]);
});

test('expiry is announced without anyone opening the payment, and a cancelled refund is not announced', async () => {
  const { checkout } = await openShop();
  await sendProof(context.app, { checkout });
  await approve(checkout);
  const input = async (extra) => ({ paymentId: checkout.payment._id, version: (await Payment.findById(checkout.payment._id)).version, reason: 'Customer asked for it', codeConfirmed: true, ...extra });
  const refund = await requestRefund(await input({ amountMinor: 109_900, destination: 'GCash 9876' }), ACTOR);
  await cancelRefund(await input({ refundId: refund._id }), ACTOR);
  assert.deepEqual(await types(), ['payment.submitted', 'payment.verified']);

  const second = await openShop();
  await Payment.updateOne({ _id: second.checkout.payment._id }, { expiresAt: new Date(0) });
  assert.equal(await expireOverdue(), 1);
  assert.equal(await expireOverdue(), 0);
  assert.equal((await types()).at(-1), 'payment.expired');

  const third = await openShop();
  await sendProof(context.app, { checkout: third.checkout });
  const { version } = await Payment.findById(third.checkout.payment._id);
  await requestCorrection({ paymentId: third.checkout.payment._id, version, reason: 'The photo is too dark to read' }, ACTOR);
  const [last] = (await rows()).slice(-1);
  assert.equal(last.type, 'payment.correction_required');
  assert.ok(!last.body.includes('too dark'), 'the reviewer text stays in HelloPay');
});

test('admins set the address and see the secret once; other roles cannot', async () => {
  const { project, key } = await makeProject();
  const page = `/admin/projects/${project._id}`;
  const { agent } = await signIn(context.app, await makeUser('super_admin'));
  const refused = await postForm(agent, page, `${page}/webhook`, { url: 'http://169.254.169.254/latest', reason });
  assert.equal(refused.status, 422);
  assert.equal((await postForm(agent, page, `${page}/webhook`, { url: url(), reason: '' })).status, 422);
  assert.equal((await Project.findById(project._id)).webhook, null);
  const saved = await postForm(agent, page, `${page}/webhook`, { url: url(), reason });
  const [, secret] = saved.text.match(/id="issued-secret">(hp_whsec_[\w-]{43})</);
  assert.ok(!(await agent.get(page)).text.includes(secret));
  const replaced = await postForm(agent, page, `${page}/webhook/secret`, { reason });
  assert.match(replaced.text, /id="issued-secret">hp_whsec_/);

  await createViaApi(context.app, key);
  listener = (_req, res) => res.writeHead(404).end();
  await deliverAll();
  assert.match((await agent.get('/admin')).text, /1 update was<\/a>|1 update was not delivered/);
  const list = await agent.get('/admin/updates');
  assert.match(list.text, /Project answered 404/);
  const [row] = await rows();
  assert.equal((await postForm(agent, '/admin/updates', `/admin/updates/${row._id}/resend`, {})).status, 303);
  assert.equal((await postForm(agent, '/admin/updates', `/admin/updates/${row._id}/resend`, {})).status, 409);
  await deliverAll();
  assert.equal((await postForm(agent, '/admin/updates', '/admin/updates/resend-failed', {})).status, 303);
  listener = (_req, res) => res.end();
  assert.deepEqual(await deliverAll(), ['sent']);

  const finance = (await signIn(context.app, await makeUser('finance_admin'))).agent;
  assert.equal((await finance.get('/admin/updates')).status, 403);
  assert.equal((await postForm(finance, '/admin', `/admin/updates/${row._id}/resend`, {})).status, 403);
  assert.equal((await postForm(finance, '/admin', `${page}/webhook`, { url: url(), reason })).status, 403);
});
