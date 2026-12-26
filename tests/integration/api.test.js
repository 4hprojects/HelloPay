import { createViaApi, makeMethods, makeProject, makeUser, paymentBody, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import request from 'supertest';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { withTransaction } from '../../src/lib/database.js';
import { CheckoutReservation } from '../../src/modules/capacity/capacity.model.js';
import { recordTransaction } from '../../src/modules/capacity/capacity.service.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { Payment, PaymentEvent } from '../../src/modules/payments/payment.model.js';
import { transition } from '../../src/modules/payments/payment.service.js';
import { ApiCredential, Project } from '../../src/modules/projects/project.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';

const context = useApp();
const schemas = JSON.parse(await readFile(new URL('../../docs/openapi.json', import.meta.url), 'utf8')).components.schemas;
const get = (key, path) => request(context.app).get(`/api/v1${path}`).set('Authorization', `Bearer ${key}`);
const post = (key, path) => request(context.app).post(`/api/v1${path}`).set('Authorization', `Bearer ${key}`);
const assertShape = (body, schema) => assert.deepEqual(Object.keys(body).sort(), Object.keys(schemas[schema].properties).sort());

test('T01: repeating a request returns the same payment and link', async () => {
  const { key } = await makeProject();
  const body = paymentBody();
  const first = await createViaApi(context.app, key, body, 'same-key-1');
  const second = await createViaApi(context.app, key, body, 'same-key-1');
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assertShape(first.body, 'CreatedPayment');
  assert.equal(first.body.status, 'awaiting_payment');
  assert.equal(first.body.customer.email, 'r***@example.test');
});

test('T01: twelve parallel identical requests create one payment and one event', async () => {
  const { key, project } = await makeProject();
  const body = paymentBody();
  const responses = await Promise.all(Array.from({ length: 12 }, () => createViaApi(context.app, key, body, 'parallel-1')));
  assert.equal(responses.filter((response) => response.status === 201).length, 1);
  assert.equal(responses.filter((response) => response.status === 200).length, 11);
  assert.equal(new Set(responses.map((response) => response.body.checkoutUrl)).size, 1);
  assert.equal(await Payment.countDocuments({ projectId: project._id }), 1);
  assert.equal(await PaymentEvent.countDocuments({ projectId: project._id }), 1);
});

test('T02: same key with a different body is refused', async () => {
  const { key } = await makeProject();
  const body = paymentBody();
  await createViaApi(context.app, key, body, 'conflict-1');
  const response = await createViaApi(context.app, key, { ...body, amountMinor: 100 }, 'conflict-1');
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(Object.keys(response.body.error).sort(), ['code', 'correlationId', 'message']);
});

test('one order cannot have two open payments, even in parallel', async () => {
  const { key, project } = await makeProject();
  const body = paymentBody();
  const responses = await Promise.all(Array.from({ length: 8 }, (_, index) => createViaApi(context.app, key, body, `order-race-${index}`)));
  assert.equal(responses.filter((response) => response.status === 201).length, 1);
  const refused = responses.filter((response) => response.status === 409);
  assert.equal(refused.length, 7);
  assert.equal(refused[0].body.error.code, 'ORDER_HAS_ACTIVE_PAYMENT');
  assert.equal(await Payment.countDocuments({ projectId: project._id }), 1);
});

test('T03: another tenant sees 404, and bad keys see 401', async () => {
  const owner = await makeProject();
  const other = await makeProject();
  const { body } = await createViaApi(context.app, owner.key);
  const foreign = await get(other.key, `/payments/${body.paymentId}`);
  const missing = await get(other.key, '/payments/HP-NOTHING');
  assert.equal(foreign.status, 404);
  assert.deepEqual({ ...foreign.body.error, correlationId: 0 }, { ...missing.body.error, correlationId: 0 });
  assert.equal((await post(other.key, `/payments/${body.paymentId}/cancel`)).status, 404);
  for (const key of ['', 'nonsense', `${owner.key.slice(0, -1)}${owner.key.endsWith('A') ? 'B' : 'A'}`]) {
    assert.equal((await get(key, `/payments/${body.paymentId}`)).status, 401);
  }
});

test('the same order and key in two projects stay separate', async () => {
  const [a, b] = [await makeProject(), await makeProject()];
  const body = paymentBody();
  const [first, second] = [await createViaApi(context.app, a.key, body, 'shared-key'), await createViaApi(context.app, b.key, body, 'shared-key')];
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.body.paymentId, second.body.paymentId);
});

test('revoked, expired and under-scoped keys are refused', async () => {
  const { key, credential } = await makeProject({ scopes: ['payments:read'] });
  assert.equal((await createViaApi(context.app, key)).body.error.code, 'SCOPE_REQUIRED');
  await ApiCredential.updateOne({ _id: credential._id }, { expiresAt: new Date(Date.now() - 1) });
  assert.equal((await get(key, '/payments/x')).status, 401);
  await ApiCredential.updateOne({ _id: credential._id }, { expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date() });
  assert.equal((await get(key, '/payments/x')).status, 401);
});

test('T04: the stored amount cannot be changed after creation', async () => {
  const { key } = await makeProject();
  const { body } = await createViaApi(context.app, key);
  await Payment.updateOne({ publicId: body.paymentId }, { $set: { amountMinor: 1 } });
  const read = await get(key, `/payments/${body.paymentId}?amountMinor=1`);
  assert.equal(read.body.amountMinor, 109_900);
  assertShape(read.body, 'Payment');
  assertShape((await get(key, `/payments/${body.paymentId}/status`)).body, 'Status');
});

test('a disabled project cannot open checkouts but can read and repeat old ones', async () => {
  const { key, project } = await makeProject();
  const body = paymentBody();
  const { body: created } = await createViaApi(context.app, key, body, 'before-pause');
  await Project.updateOne({ _id: project._id }, { enabled: false });
  assert.equal((await createViaApi(context.app, key)).body.error.code, 'PROJECT_DISABLED');
  assert.equal((await createViaApi(context.app, key, body, 'before-pause')).status, 200);
  assert.equal((await get(key, `/payments/${created.paymentId}`)).status, 200);
});

test('cancel is repeatable, frees the order and is refused after proof', async () => {
  const { key } = await makeProject();
  const body = paymentBody();
  const { body: created } = await createViaApi(context.app, key, body);
  const path = `/payments/${created.paymentId}/cancel`;
  const [first, again] = [await post(key, path), await post(key, path)];
  assert.equal(first.body.status, 'cancelled');
  assert.deepEqual(again.body, first.body);
  const next = await createViaApi(context.app, key, body);
  assert.equal(next.status, 201);
  await Payment.updateOne({ publicId: next.body.paymentId }, { state: 'proof_submitted' });
  assert.equal((await post(key, `/payments/${next.body.paymentId}/cancel`)).status, 409);
});

test('expiry frees the order only if no QR was shown', async () => {
  const { key } = await makeProject();
  const past = new Date(Date.now() - 1000);
  for (const [qrShownAt, expected] of [[null, 201], [past, 409]]) {
    const body = paymentBody();
    const { body: created } = await createViaApi(context.app, key, body);
    await Payment.updateOne({ publicId: created.paymentId }, { expiresAt: past, qrShownAt });
    assert.equal((await createViaApi(context.app, key, body)).status, expected);
    assert.equal((await get(key, `/payments/${created.paymentId}/status`)).body.status, 'expired');
  }
});

test('R05: an expired payment whose QR was shown can be cancelled to free the order, unless its money is known', async () => {
  const { key, project } = await makeProject();
  await makeMethods(project);
  const method = await PaymentMethod.findOne({ provider: 'maribank' });
  const expireAfterQr = async (body) => {
    const { body: created } = await createViaApi(context.app, key, body);
    await selectMethod(await Payment.findOne({ publicId: created.paymentId }), method._id);
    await Payment.updateOne({ publicId: created.paymentId }, { expiresAt: new Date(Date.now() - 1000) });
    return created.paymentId;
  };
  const body = paymentBody();
  const id = await expireAfterQr(body);
  assert.equal((await createViaApi(context.app, key, body)).body.error.code, 'ORDER_HAS_ACTIVE_PAYMENT');
  assert.equal((await post(key, `/payments/${id}/cancel`)).body.status, 'cancelled');
  assert.equal((await createViaApi(context.app, key, body)).status, 201);
  assert.equal((await CheckoutReservation.findOne({ paymentId: (await Payment.findOne({ publicId: id }))._id })).state, 'active', 'the bank room waits for the bank check');

  const paid = await expireAfterQr(paymentBody());
  await recordTransaction('maribank', { direction: 'in', amountMinor: 109_900, receiptAt: new Date(), reference: '', note: '', classification: 'checkout', paymentId: paid, confirmedDistinct: true }, { actorType: 'user', actorId: 'finance-test' });
  const refused = await post(key, `/payments/${paid}/cancel`);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'NOT_CANCELLABLE']);
  assert.equal((await Payment.findOne({ publicId: paid })).holdsOrder, true);
});

test('state changes: one parallel winner, no verification, and history is append-only', async () => {
  const { key } = await makeProject();
  const { body } = await createViaApi(context.app, key);
  const payment = await Payment.findOne({ publicId: body.paymentId });
  const actor = { actorType: 'system', actorId: null };
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, () => withTransaction((session) => transition(payment, 'proof_submitted', { actor }, session))),
  );
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const events = await PaymentEvent.find({ paymentId: payment._id }).sort({ sequence: 1 });
  assert.deepEqual(events.map((event) => [event.sequence, event.fromState, event.toState]), [
    [1, null, 'awaiting_payment'],
    [2, 'awaiting_payment', 'proof_submitted'],
  ]);
  await assert.rejects(PaymentEvent.deleteOne({ _id: events[0]._id }), /append-only/);
  payment.state = 'review_required';
  await assert.rejects(transition(payment, 'verified', { actor }), { code: 'NO_ALLOCATION' });
});

test('methods show availability without private bank details', async () => {
  const { key, project } = await makeProject();
  await makeMethods(project);
  await PaymentMethod.updateOne({ provider: 'cimb' }, { maxMinor: 200 });
  const { body } = await get(key, '/payment-methods?currency=PHP&amountMinor=109900');
  assert.deepEqual(body.methods.map((method) => [method.provider, method.available]), [['maribank', true], ['cimb', false], ['paypal', false]]);
  assert.doesNotMatch(JSON.stringify(body), /8765|4321|payee/i);
  assert.equal((await get(key, '/payment-methods?currency=PHP')).status, 422);
  const other = await makeProject();
  assert.deepEqual((await get(other.key, '/payment-methods?currency=PHP&amountMinor=109900')).body.methods.map((method) => method.provider), ['paypal']);
});

test('R15: a currency without any method is refused, but an earlier request can still be repeated', async () => {
  const { key, project } = await makeProject();
  const refused = await createViaApi(context.app, key, paymentBody({ currency: 'USD' }));
  assert.deepEqual([refused.status, refused.body.error.code], [422, 'CURRENCY_NOT_AVAILABLE']);
  const body = paymentBody();
  const { body: created } = await createViaApi(context.app, key, body, 'before-removal');
  await PaymentMethod.updateMany({}, { $pull: { projectIds: project._id } });
  assert.equal((await createViaApi(context.app, key, paymentBody())).status, 422);
  const again = await createViaApi(context.app, key, body, 'before-removal');
  assert.deepEqual([again.status, again.body.paymentId], [200, created.paymentId]);
});

test('malformed JSON gets a stable error without internals', async () => {
  const { key } = await makeProject();
  const response = await post(key, '/payments').set('Content-Type', 'application/json').send('{bad');
  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'INVALID_JSON');
  assert.doesNotMatch(response.text, /at |SyntaxError/);
});

test('admin: create a project, issue a working key, see it once, revoke it', async () => {
  const user = await makeUser('super_admin');
  const { agent } = await signIn(context.app, user);
  const form = { slug: 'admin-made', name: 'Admin <made>', origins: 'https://made.example.test' };
  const bad = await postForm(agent, '/admin/projects/new', '/admin/projects', { ...form, origins: 'http://made.example.test' });
  assert.equal(bad.status, 422);
  const { headers } = await postForm(agent, '/admin/projects/new', '/admin/projects', form);
  const issued = await postForm(agent, headers.location, `${headers.location}/keys`, { label: 'server', scopes: ['payments:create', 'payments:read'] });
  const key = issued.text.match(/id="issued-key">([^<]+)</)[1];
  assert.match(issued.text, /Admin &lt;made&gt;/);
  assert.doesNotMatch((await agent.get(headers.location)).text, new RegExp(key));
  const body = paymentBody({ returnUrl: 'https://made.example.test/' });
  assert.equal((await createViaApi(context.app, key, body)).body.error.code, 'CURRENCY_NOT_AVAILABLE', 'a new project has no payment method yet');
  await makeMethods({ _id: headers.location.split('/').at(-1) });
  assert.equal((await createViaApi(context.app, key, body)).status, 201);

  const { _id } = await ApiCredential.findOne({ prefix: key.split('_')[2] });
  await postForm(agent, headers.location, `${headers.location}/keys/${_id}/revoke`, {});
  assert.equal((await get(key, '/payments/x')).status, 401);
  const actions = (await AuditLog.find({ actorId: String(user._id) })).map((entry) => entry.action);
  for (const action of ['project.create', 'credential.issue', 'credential.revoke']) {
    assert.ok(actions.includes(action), action);
  }
  assert.ok(!JSON.stringify(await AuditLog.find()).includes(key.split('_')[3]));
});

test('admin: other roles cannot open projects', async () => {
  const { agent } = await signIn(context.app, await makeUser('finance_admin'));
  assert.equal((await agent.get('/admin/projects')).status, 403);
});
