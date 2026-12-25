import { createViaApi, makeCheckout, makeProject, makeUser, paymentBody, postForm, receipt, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import request from 'supertest';
import { config } from '../../src/config/index.js';
import { sha256 } from '../../src/lib/crypto.js';
import { ProofAttempt } from '../../src/modules/evidence/proof.model.js';
import { evidenceStorage } from '../../src/modules/evidence/storage.js';
import { Payment, PaymentEvent } from '../../src/modules/payments/payment.model.js';
import { STATES } from '../../src/modules/payments/states.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { AuditLog } from '../../src/modules/audit/audit.js';

const context = useApp();
const http = () => request(context.app);
const reload = (payment) => Payment.findById(payment._id);

async function choose(checkout, provider = 'maribank') {
  const method = await PaymentMethod.findOne({ provider });
  return http().post(`${checkout.path}/method`).type('form').send({ method: String(method._id) });
}
const sendProof = (checkout, image, { reference = 'REF 0012345', name = 'receipt.png', accept = 'application/json' } = {}) =>
  http().post(`${checkout.path}/proofs`).set('Accept', accept).field('reference', reference).attach('proof', image, name);
const storedFiles = async () =>
  (await readdir(config.evidenceDir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile());

test('the QR stays hidden until a method is chosen, and the time limit starts once', async () => {
  const checkout = await makeCheckout(context.app);
  const page = await http().get(checkout.path);
  assert.match(page.text, /PHP 1,099\.00/);
  assert.doesNotMatch(page.text, /qr\.png|4321/);
  assert.equal(page.headers['referrer-policy'], 'same-origin');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal((await http().get(`${checkout.path}/qr.png`)).status, 404);
  assert.equal((await sendProof(checkout, await receipt())).body.error.code, 'PROOF_NOT_ACCEPTED');

  assert.equal((await choose(checkout)).status, 303);
  const first = await reload(checkout.payment);
  assert.ok(first.expiresAt - Date.now() <= config.reservationMinutes * 60_000);
  const shown = await http().get(checkout.path);
  assert.match(shown.text, /Sample only\. This code cannot receive money/);
  assert.equal((await http().get(`${checkout.path}/qr.png`)).headers['content-type'], 'image/png');

  await choose(checkout, 'cimb');
  const second = await reload(checkout.payment);
  assert.notDeepEqual(second.methodId, first.methodId);
  assert.deepEqual(second.expiresAt, first.expiresAt);
});

test('unavailable, unknown and object-shaped methods are refused', async () => {
  const checkout = await makeCheckout(context.app);
  assert.equal((await choose(checkout, 'paypal')).status, 409);
  for (const method of ['nonsense', '6b03f0e6828e10075486eb83']) {
    assert.equal((await http().post(`${checkout.path}/method`).type('form').send({ method })).status, 422);
  }
  assert.equal((await http().post(`${checkout.path}/method`).type('form').send('method[$ne]=x')).status, 422);
  assert.equal((await reload(checkout.payment)).qrShownAt, null);
});

test('T05: a good proof is stored privately and submitted, never verified', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  const image = await receipt('jpeg');
  const response = await sendProof(checkout, image, { reference: ' 000 123-AB ', name: '../../evil.html' });
  assert.equal(response.status, 201);
  assert.equal(response.body.status, 'proof_submitted');

  const payment = await reload(checkout.payment);
  assert.equal(payment.verifiedAt, null);
  const proof = await ProofAttempt.findOne({ paymentId: payment._id });
  assert.equal(proof.inputReference, '000 123-AB');
  assert.equal(proof.mime, 'image/jpeg');
  assert.equal(proof.sha256, sha256(image));
  assert.deepEqual(await evidenceStorage.get(proof.objectKey), image);
  assert.equal((await stat(path.join(config.evidenceDir, proof.objectKey))).mode & 0o777, 0o600);
  assert.ok(!proof.objectKey.includes('evil'));

  const page = await http().get(checkout.path);
  assert.match(page.text, /not verified yet/);
  assert.doesNotMatch(page.text, /Payment verified/);
  assert.deepEqual((await http().get(`${checkout.path}/status`)).body, { status: 'proof_submitted', version: 2 });
});

test('repeated and parallel submits of one proof create one attempt and leave no extra files', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  const image = await receipt();
  const before = (await storedFiles()).length;
  const responses = await Promise.all(Array.from({ length: 5 }, () => sendProof(checkout, image)));
  assert.deepEqual(responses.map((response) => response.status), [201, 201, 201, 201, 201]);
  assert.equal(new Set(responses.map((response) => response.body.attemptId)).size, 1);
  assert.equal((await sendProof(checkout, image)).status, 201);
  assert.equal(await ProofAttempt.countDocuments({ paymentId: checkout.payment._id }), 1);
  assert.equal(await PaymentEvent.countDocuments({ paymentId: checkout.payment._id }), 2);
  assert.equal((await storedFiles()).length, before + 1);
  assert.equal((await sendProof(checkout, await receipt())).body.error.code, 'PROOF_NOT_ACCEPTED');
});

test('T27: files that are not safe images are refused and never stored', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  const png = await receipt();
  const before = (await storedFiles()).length;
  const cases = [
    ['script named as image', Buffer.from('<script>alert(1)</script>'), 422, 'IMAGE_TYPE'],
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"/>'), 422, 'IMAGE_TYPE'],
    ['PDF', Buffer.from('%PDF-1.7 test'), 422, 'IMAGE_TYPE'],
    ['only a PNG signature', png.subarray(0, 8), 422, 'IMAGE_UNREADABLE'],
    ['truncated PNG', png.subarray(0, Math.floor(png.length / 2)), 422, 'IMAGE_UNREADABLE'],
    ['tiny image', await receipt('png', { width: 20, height: 20 }), 422, 'IMAGE_TOO_SMALL'],
    ['over the byte limit', Buffer.concat([png, Buffer.alloc(config.maxProofBytes)]), 413, 'IMAGE_TOO_LARGE'],
    ['empty file', Buffer.alloc(0), 422, 'IMAGE_REQUIRED'],
  ];
  for (const [name, buffer, status, code] of cases) {
    const response = await sendProof(checkout, buffer);
    assert.deepEqual([response.status, response.body.error?.code], [status, code], name);
  }
  assert.equal((await storedFiles()).length, before);
  assert.equal((await reload(checkout.payment)).state, 'awaiting_payment');
});

test('T27: a decompression bomb is refused by pixel count', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  const sharp = (await import('sharp')).default;
  const bomb = await sharp({ create: { width: 9000, height: 9000, channels: 3, background: 'white' } }).png({ compressionLevel: 9 }).toBuffer();
  assert.ok(bomb.length < 1_000_000);
  assert.equal((await sendProof(checkout, bomb)).body.error.code, 'IMAGE_TOO_LARGE');
});

test('without JavaScript, a bad reference keeps the typed value and escapes it', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  const response = await sendProof(checkout, await receipt(), { reference: '"><script>x', accept: 'text/html' });
  assert.equal(response.status, 422);
  assert.match(response.text, /value="&#34;&gt;&lt;script&gt;x"/);
  const good = await sendProof(checkout, await receipt(), { accept: 'text/html' });
  assert.equal(good.status, 303);
});

test('T15: late proof on an expired or cancelled session goes to review', async () => {
  for (const state of ['expired', 'cancelled']) {
    const checkout = await makeCheckout(context.app);
    await choose(checkout);
    await Payment.updateOne({ _id: checkout.payment._id }, state === 'expired' ? { expiresAt: new Date(0) } : { state, holdsOrder: false });
    assert.match((await http().get(checkout.path)).text, /If you already paid, send your proof/);
    const response = await sendProof(checkout, await receipt());
    assert.equal(response.body.status, 'review_required');
    assert.equal((await ProofAttempt.findOne({ paymentId: checkout.payment._id })).late, true);
    assert.equal((await reload(checkout.payment)).holdsOrder, true);
  }
});

test('R05: a customer who did not pay can start again, and late proof still works', async () => {
  const checkout = await makeCheckout(context.app);
  const restart = (path) => http().post(`${path}/restart`).type('form').send({});
  assert.equal((await restart(checkout.path)).status, 409, 'not while the checkout is open');
  await choose(checkout);
  await Payment.updateOne({ _id: checkout.payment._id }, { expiresAt: new Date(0) });
  assert.match((await http().get(checkout.path)).text, /I did not pay, start again/);
  assert.equal((await createViaApi(context.app, checkout.key, checkout.body)).status, 409);

  assert.equal((await restart(checkout.path)).status, 303);
  assert.equal((await restart(checkout.path)).status, 303, 'a repeated press is not an error');
  const after = await reload(checkout.payment);
  assert.deepEqual([after.state, after.holdsOrder], ['cancelled', false]);
  const page = await http().get(checkout.path);
  assert.match(page.text, /Return to the site to pay again/);
  assert.doesNotMatch(page.text, /I did not pay/);
  assert.equal((await createViaApi(context.app, checkout.key, checkout.body)).status, 201);
  assert.equal((await sendProof(checkout, await receipt())).body.status, 'review_required');
});

test('late proof still works when the order already has a replacement payment', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  await http().post(`/api/v1/payments/${checkout.payment.publicId}/cancel`).set('Authorization', `Bearer ${checkout.key}`);
  assert.equal((await createViaApi(context.app, checkout.key, checkout.body)).status, 201);
  assert.equal((await sendProof(checkout, await receipt())).status, 201);
  assert.equal((await reload(checkout.payment)).holdsOrder, false);
});

test('existing customers can send proof after the method is turned off', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout, 'cimb');
  await PaymentMethod.updateOne({ provider: 'cimb' }, { enabled: false });
  assert.equal((await sendProof(checkout, await receipt())).status, 201);
  await PaymentMethod.updateOne({ provider: 'cimb' }, { enabled: true });
});

test('corrections need a new image and stop at the attempt limit', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  const image = await receipt();
  await sendProof(checkout, image);
  await Payment.updateOne({ _id: checkout.payment._id }, { state: 'correction_required', customerMessage: 'Show the <b>date</b>.' });
  assert.match((await http().get(checkout.path)).text, /Show the &lt;b&gt;date/);
  assert.equal((await sendProof(checkout, image)).body.error.code, 'SAME_IMAGE');
  assert.equal((await sendProof(checkout, await receipt())).status, 201);
  await Payment.updateOne({ _id: checkout.payment._id }, { state: 'correction_required', proofAttempts: config.maxProofAttempts });
  assert.equal((await sendProof(checkout, await receipt())).body.error.code, 'PROOF_NOT_ACCEPTED');
});

test('T16: with every method off, checkout says so and shows no QR', async () => {
  const { project, key } = await makeProject();
  const { body } = await createViaApi(context.app, key, paymentBody());
  await PaymentMethod.updateMany({}, { $pull: { projectIds: project._id } });
  const page = await http().get(new URL(body.checkoutUrl).pathname);
  assert.match(page.text, /No payment method is available right now/);
  assert.doesNotMatch(page.text, /qr\.png/);
});

test('T33: bad links are refused alike without echoing the token', async () => {
  const wrong = 'A'.repeat(43);
  for (const token of [wrong, 'short', '%00', 'x'.repeat(500)]) {
    const page = await http().get(`/checkout/${token}`);
    assert.equal(page.status, 404);
    assert.match(page.text, /This checkout link is not valid/);
  }
  assert.doesNotMatch((await http().get(`/checkout/${wrong}`)).text, new RegExp(wrong));
  assert.equal((await http().get('/checkout/%E0%A4%A')).status, 400);
});

test('proof uploads are limited per checkout link, not per network', async () => {
  const [busy, other] = [await makeCheckout(context.app), await makeCheckout(context.app)];
  await choose(busy);
  await choose(other);
  const statuses = [];
  for (let index = 0; index < 21; index += 1) {
    statuses.push((await sendProof(busy, Buffer.from('not an image'))).status);
  }
  assert.deepEqual([statuses[19], statuses[20]], [422, 429]);
  assert.equal((await sendProof(other, await receipt())).status, 201);
});

test('posts started by another site are refused', async () => {
  const checkout = await makeCheckout(context.app);
  const response = await http().post(`${checkout.path}/method`).set('Sec-Fetch-Site', 'cross-site').type('form').send({ method: 'x' });
  assert.equal(response.status, 403);
});

test('every state renders, and only verified claims the money arrived', async () => {
  const checkout = await makeCheckout(context.app);
  await choose(checkout);
  for (const state of STATES) {
    await Payment.updateOne({ _id: checkout.payment._id }, { state });
    const page = await http().get(checkout.path);
    assert.equal(page.status, 200, state);
    assert.equal(/We received your payment/.test(page.text), state === 'verified', state);
    assert.equal(/id="proof-form"/.test(page.text), ['awaiting_payment', 'correction_required', 'expired', 'cancelled'].includes(state), state);
  }
});

test('admin: method settings are versioned, audited and refuse full account numbers', async () => {
  const { project } = await makeCheckout(context.app);
  const { agent } = await signIn(context.app, await makeUser('super_admin'));
  const { version } = await PaymentMethod.findOne({ provider: 'cimb' });
  const form = { version, displayName: 'CIMB', payeeName: 'New Payee', lastDigits: '99', min: '1.00', max: '1,099.00', enabled: 'on', projectIds: String(project._id), reason: 'Payee renamed' };
  const save = (fields) => postForm(agent, '/admin/methods/cimb', '/admin/methods/cimb', { ...form, ...fields });
  assert.equal((await save({ lastDigits: '1234567890' })).status, 422);
  assert.equal((await save({ reason: '' })).status, 422);
  assert.equal((await save({ max: '10.5' })).status, 422);
  assert.equal((await save({})).headers.location, '/admin/methods');
  assert.equal((await save({})).status, 409, 'stale version');
  const method = await PaymentMethod.findOne({ provider: 'cimb' });
  assert.deepEqual([method.version, method.maxMinor, method.payeeName], [version + 1, 109_900, 'New Payee']);
  const entry = await AuditLog.findOne({ action: 'method.update' });
  assert.equal(entry.before.payeeName, 'HelloPay Test Payee');
  assert.equal(entry.reason, 'Payee renamed');
  assert.equal((await agent.get('/admin/methods')).status, 200);
  assert.equal((await agent.get('/admin/methods/gcash')).status, 404);
});

test('admin: project roles see only their own payments', async () => {
  const own = await makeCheckout(context.app);
  const other = await makeCheckout(context.app);
  const { agent } = await signIn(context.app, await makeUser('project_admin', own.project._id));
  const page = await agent.get('/admin/payments');
  assert.match(page.text, new RegExp(own.payment.publicId));
  assert.doesNotMatch(page.text, new RegExp(other.payment.publicId));
  assert.doesNotMatch(page.text, /runner@example/);
  assert.equal((await agent.get('/admin/methods')).status, 403);
  const { agent: global } = await signIn(context.app, await makeUser('finance_admin'));
  assert.match((await global.get('/admin/payments?status=awaiting_payment')).text, new RegExp(other.payment.publicId));
});
