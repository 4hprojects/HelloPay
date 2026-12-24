import { makeCheckout, makeUser, receipt, signIn, smallReceipt, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { config } from '../../src/config/index.js';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { selectMethod } from '../../src/modules/checkout/checkout.service.js';
import { ProofAttempt } from '../../src/modules/evidence/proof.model.js';
import { submitProof } from '../../src/modules/evidence/proof.service.js';
import { createEngine } from '../../src/modules/ocr/engine.js';
import { OcrJob, OcrResult } from '../../src/modules/ocr/ocr.model.js';
import { enqueueMissing, LEASE_MS, openContent, processNext } from '../../src/modules/ocr/ocr.service.js';
import { Payment, PaymentEvent } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { ProofCheck } from '../../src/modules/validation/check.model.js';
import { receiptFile } from '../helpers/receipts.js';

const context = useApp();
const real = createEngine();
after(() => real.stop());
beforeEach(() => OcrJob.collection.deleteMany({})); // each test sees only its own queue

const word = (text, confidence = 95) => ({ text, confidence, bbox: { x0: 0, y0: 0, x1: 9, y1: 9 } });
const reads = (text, confidence) => ({ recognize: async () => ({ text, confidence: 90, lines: [{ ...word(text, confidence), words: [word(text, confidence)] }] }) });
const fails = (code) => ({ recognize: async () => { throw Object.assign(new Error('secret receipt text'), { code }); } });
const later = (ms) => new Date(Date.now() + ms);
const reload = ({ payment }) => Payment.findById(payment._id);

let sentCount = 0;
async function sent(image, reference = `REF ${String((sentCount += 1)).padStart(4, '0')} 12345`) {
  const checkout = await makeCheckout(context.app);
  const method = await PaymentMethod.findOne({ provider: 'maribank' });
  const payment = await selectMethod(checkout.payment, method._id);
  const { attempt } = await submitProof(payment ?? (await reload(checkout)), { buffer: image ?? (await smallReceipt()), reference });
  return { ...checkout, proof: attempt, job: await OcrJob.findOne({ proofId: attempt._id }) };
}
const jobOf = (item) => OcrJob.findById(item.job._id);
const fileOf = (item) => path.join(config.evidenceDir, item.proof.objectKey);

test('a proof is read by the real engine and moves to manual review, never to verified', async () => {
  const image = await receiptFile('wallet-light.png');
  const item = await sent(image, '0012 3456 78901');
  // The fictional receipt has a fixed date, so move this checkout to that moment.
  await Payment.collection.updateOne({ _id: item.payment._id }, { $set: { qrShownAt: new Date('2026-12-24T06:45:00Z'), expiresAt: new Date('2026-12-24T07:15:00Z') } });
  await ProofAttempt.collection.updateOne({ _id: item.proof._id }, { $set: { createdAt: new Date('2026-12-24T06:51:00Z') } });
  assert.equal(item.job.state, 'queued');
  assert.equal(await processNext(real), true);
  assert.equal(await processNext(real), false);
  const payment = await reload(item);
  assert.deepEqual([payment.state, payment.verifiedAt], ['pending_manual_verification', null]);
  const result = await OcrResult.findOne({ proofId: item.proof._id });
  assert.equal(result.readable, true);
  assert.match(result.version, /^tesseract\.js-7\.0\.0\/eng-1\.0\.0-best_int\/prepare-1$/);
  const { text, lines } = openContent(result);
  assert.match(text, /0012 3456 78901/);
  const amount = lines.find((line) => line.text === 'PHP 1,099.00');
  const drawnAt = [199, 451, 885, 534]; // where the amount is in the original image
  assert.ok(amount.box.every((side, index) => Math.abs(side - drawnAt[index]) <= 4), `box is in original pixels: ${amount.box}`);
  assert.doesNotMatch(JSON.stringify(result), /1,099|Sample Payee/, 'text is not stored in the clear');
  await assert.rejects(OcrResult.deleteOne({ _id: result._id }), /append-only/);
});

test('T06: an unreadable receipt goes to review with nothing guessed', async () => {
  const item = await sent(await receiptFile('unreadable-blur.jpg'));
  await processNext(real);
  assert.equal((await reload(item)).state, 'review_required');
  assert.equal((await OcrResult.findOne({ proofId: item.proof._id })).readable, false);
  assert.equal((await jobOf(item)).state, 'done');
  const unsure = await sent();
  await processNext(reads('PHP 1,099.00 REF 12345678', 30));
  assert.equal((await reload(unsure)).state, 'review_required', 'plenty of text, but all of it doubtful');
});

test('parallel workers read each proof once', async () => {
  const items = [await sent(), await sent(), await sent()];
  const engine = reads('PHP 1,099.00 paid');
  await Promise.all(Array.from({ length: 8 }, () => processNext(engine)));
  for (const item of items) {
    assert.equal(await OcrResult.countDocuments({ proofId: item.proof._id }), 1);
    assert.equal((await jobOf(item)).attempts, 1);
    assert.equal(await PaymentEvent.countDocuments({ paymentId: item.payment._id, toState: 'pending_manual_verification' }), 1);
  }
});

test('a failed reading is tried three times, then a person takes over', async () => {
  const item = await sent();
  const engine = fails('OCR_TIMEOUT');
  await processNext(engine);
  assert.deepEqual([(await jobOf(item)).state, (await reload(item)).state], ['queued', 'proof_submitted']);
  assert.equal(await processNext(engine), false, 'not due yet');
  await processNext(engine, later(11_000));
  await processNext(engine, later(80_000));
  const job = await jobOf(item);
  assert.deepEqual([job.state, job.attempts, job.errorCode], ['failed', 3, 'OCR_TIMEOUT']);
  assert.equal((await reload(item)).state, 'review_required');
  assert.equal(await processNext(engine, later(LEASE_MS * 9)), false);
});

test('a worker that dies loses its lease, and cannot overwrite the next worker', async () => {
  const item = await sent();
  let release;
  const slow = { recognize: () => new Promise((resolve) => { release = () => resolve(reads('late answer 123456').recognize()); }) };
  const first = processNext(slow);
  while (!release) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(await processNext(reads('too early')), false);
  await processNext(reads('second worker 123456'), later(LEASE_MS + 1000));
  release();
  await first;
  const results = await OcrResult.find({ proofId: item.proof._id });
  assert.deepEqual(results.map((result) => openContent(result).text), ['second worker 123456']);
  assert.equal((await jobOf(item)).state, 'done');
});

test('an image that keeps killing the worker is given up, not retried forever', async () => {
  const item = await sent();
  await OcrJob.updateOne({ _id: item.job._id }, { state: 'running', attempts: 3, lease: 'dead', dueAt: later(-1000) });
  await processNext({ recognize: () => assert.fail('must not read it again') });
  assert.deepEqual([(await jobOf(item)).errorCode, (await reload(item)).state], ['WORKER_STOPPED', 'review_required']);
});

test('files are encrypted, bound to their name, and checked against the recorded hash', async () => {
  const image = await receipt();
  const [damaged, swapped, missing, replaced] = [await sent(image), await sent(), await sent(), await sent()];
  const stored = await readFile(fileOf(damaged));
  assert.equal(stored.includes(image.subarray(0, 8)), false);
  stored[stored.length - 1] ^= 1;
  await writeFile(fileOf(damaged), stored);
  await writeFile(fileOf(swapped), await readFile(fileOf(replaced)));
  await rm(fileOf(missing));
  await writeFile(fileOf(replaced), await receipt()); // a plain file someone put in its place
  const engine = { recognize: () => assert.fail('damaged evidence must not be read') };
  while (await processNext(engine)) { /* until the queue is empty */ }
  for (const [item, code] of [[damaged, 'EVIDENCE_DAMAGED'], [swapped, 'EVIDENCE_DAMAGED'], [missing, 'EVIDENCE_MISSING'], [replaced, 'EVIDENCE_DAMAGED']]) {
    const job = await jobOf(item);
    assert.deepEqual([job.state, job.attempts, job.errorCode], ['failed', 1, code]);
    assert.equal((await reload(item)).state, 'review_required');
  }
});

test('proofs stored before the worker existed are queued once, and their plain files still open', async () => {
  const image = await receipt();
  const item = await sent(image);
  await writeFile(fileOf(item), image);
  await OcrJob.collection.deleteMany({});
  assert.ok((await enqueueMissing()) >= 1);
  assert.equal(await enqueueMissing(), 0);
  await OcrJob.collection.deleteMany({ proofId: { $ne: item.proof._id } });
  await processNext(reads('PHP 1,099.00 paid'));
  assert.equal((await reload(item)).state, 'pending_manual_verification');
});

test('reading an old proof does not move a payment that has moved on', async () => {
  const item = await sent();
  await Payment.updateOne({ _id: item.payment._id }, { state: 'correction_required' });
  await processNext(reads('PHP 1,099.00 paid'));
  assert.equal((await reload(item)).state, 'correction_required');
  await Payment.updateOne({ _id: item.payment._id }, { state: 'proof_submitted', proofAttempts: 2 });
  await OcrResult.collection.deleteMany({ proofId: item.proof._id });
  await ProofCheck.collection.deleteMany({ proofId: item.proof._id });
  await OcrJob.updateOne({ _id: item.job._id }, { state: 'queued', dueAt: new Date() });
  await processNext(reads('PHP 1,099.00 paid'));
  assert.equal((await reload(item)).state, 'proof_submitted', 'a newer proof is still waiting');
});

test('only finance, payment and super admins see receipts, and every view is recorded', async () => {
  const image = await receiptFile('wallet-light.png');
  const item = await sent(image);
  await processNext(real);
  const page = `/admin/payments/${item.payment.publicId}`;
  const file = `${page}/proofs/1/image`;
  assert.equal((await request(context.app).get(file)).status, 303);

  const viewer = await makeUser('payment_admin');
  const { agent } = await signIn(context.app, viewer);
  const shown = await agent.get(page);
  assert.match(shown.text, /0012 3456 78901/);
  assert.match(shown.text, /does not show that the money arrived/);
  assert.doesNotMatch(shown.text, /runner@example\.test/);
  const picture = await agent.get(file);
  assert.deepEqual(picture.body, image);
  assert.equal(picture.headers['content-type'], 'image/png');
  assert.equal(picture.headers['cache-control'], 'no-store');
  assert.equal(picture.headers['x-content-type-options'], 'nosniff');
  assert.match(picture.headers['content-security-policy'], /sandbox/);
  const views = await AuditLog.find({ action: 'proof.viewed', actorId: String(viewer._id) }).sort({ _id: 1 });
  assert.deepEqual(views.map((view) => view.after.part), ['text', 'image']);
  for (const wrong of [`${page}/proofs/2/image`, `${page}/proofs/x/image`, '/admin/payments/HP-NOPE']) {
    assert.equal((await agent.get(wrong)).status, 404);
  }

  await writeFile(fileOf(item), 'broken');
  assert.equal((await agent.get(file)).status, 500);

  for (const role of ['project_admin', 'support']) {
    const { agent: scoped } = await signIn(context.app, await makeUser(role, item.project._id));
    const text = (await scoped.get(page)).text;
    assert.match(text, new RegExp(item.payment.publicId));
    assert.doesNotMatch(text, /REF \d{4} 12345|3456 78901|proofs\/1/);
    assert.equal((await scoped.get(file)).status, 403);
    const other = await sent();
    assert.equal((await scoped.get(`/admin/payments/${other.payment.publicId}`)).status, 404);
  }
  assert.ok(await ProofAttempt.exists({ _id: item.proof._id }));
});
