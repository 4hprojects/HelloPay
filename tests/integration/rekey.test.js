// R12: the encryption key can be replaced without losing or changing any record.
import { makeCheckout, makeUser, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { config } from '../../src/config/index.js';
import { createKeyRing, keyedHash } from '../../src/lib/crypto.js';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { purposeOf, resolveKey } from '../../src/modules/evidence/storage.js';
import { ProofAttempt } from '../../src/modules/evidence/proof.model.js';
import { SEALED_FIELDS } from '../../src/modules/monitoring/rekey.js';
import { processNext } from '../../src/modules/ocr/ocr.service.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { rejectPayment } from '../../src/modules/review/review.service.js';
import { configureWebhook, rotateSecret } from '../../src/modules/webhooks/webhook.service.js';
import { engineFor, sendProof } from '../helpers/proofs.js';

const context = useApp();
const ACTOR = { actorType: 'system', actorId: 'test' };
const base64 = (key) => key.toString('base64');
const newKey = randomBytes(32);
const oldKey = config.encryptionKeys[0];

/** Run a script the way an operator does, in its own process with its own keys. */
const run = (script, args, keys) =>
  new Promise((resolve) => {
    execFile(process.execPath, [`scripts/${script}`, ...args], { env: { ...process.env, ...keys } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
  });
const both = { ENCRYPTION_KEY: base64(newKey), ENCRYPTION_KEYS_OLD: base64(oldKey), HASH_KEY: base64(oldKey) };
const onlyNew = { ...both, ENCRYPTION_KEYS_OLD: '' };

async function sealedValues() {
  const values = [];
  for (const [collection, field, purpose] of SEALED_FIELDS) {
    const documents = await mongoose.connection.db.collection(collection).find({ [field]: { $type: 'string' } }).sort({ _id: 1 }).toArray();
    assert.ok(documents.length > 0, `the test needs data in ${collection}.${field}`);
    for (const document of documents) {
      values.push({ purpose, sealed: field.split('.').reduce((value, name) => value[name], document) });
    }
  }
  return values;
}
/** Everything except the sealed text itself, to show that nothing else changed. */
async function otherContent() {
  const all = {};
  for (const [collection] of SEALED_FIELDS) {
    const documents = await mongoose.connection.db.collection(collection).find().sort({ _id: 1 }).toArray();
    all[collection] = JSON.stringify(documents, (name, value) => (/Sealed$|^secret$/.test(name) ? undefined : value));
  }
  return all;
}

test('the list of encrypted fields matches the models', () => {
  const found = [];
  const walk = (schema, collection, prefix = '') => schema.eachPath((name, type) => {
    if (type.schema) {
      walk(type.schema, collection, `${prefix}${name}.`);
    } else if (/Sealed$/.test(name) || name === 'mfa.secret') {
      found.push(`${collection}.${prefix}${name}`);
    }
  });
  for (const model of Object.values(mongoose.models)) {
    walk(model.schema, model.collection.name);
  }
  assert.deepEqual([...new Set(found)].sort(), SEALED_FIELDS.map(([collection, field]) => `${collection}.${field}`).sort());
});

test('R12: a new key takes over all data and images, can be started again, and the old key is not needed after', async () => {
  const item = await sendProof(context.app);
  await processNext(engineFor(['PHP 1,099.00']));
  const { version } = await Payment.findById(item.payment._id);
  await rejectPayment({ paymentId: item.payment._id, version, reason: 'Not a receipt at all' }, ACTOR); // makes an email
  await configureWebhook(item.project._id, { url: 'https://shop.example.test/hook', reason: 'Test receiver' }, ACTOR);
  await rotateSecret(item.project._id, { reason: 'Test receiver' }, ACTOR);
  await signIn(context.app, await makeUser('super_admin'));
  await makeCheckout(context.app);
  const { objectKey } = await ProofAttempt.findOne();
  const oldRing = createKeyRing([oldKey]);
  const newRing = createKeyRing([newKey]);
  const before = (await sealedValues()).map(({ sealed, purpose }) => oldRing.decrypt(sealed, purpose));
  const image = oldRing.openBytes(await readFile(resolveKey(objectKey)), purposeOf(objectKey));
  const other = await otherContent();

  const counted = await run('rekey.js', [], both);
  assert.equal(counted.code, 1);
  assert.match(counted.output, /^0 already use the current key, 0 changed now, \d+ still need an old key, 0 cannot be opened/);
  assert.deepEqual((await sealedValues()).map(({ sealed, purpose }) => oldRing.decrypt(sealed, purpose)), before, 'counting changes nothing');

  const first = await run('rekey.js', ['--write'], both);
  assert.equal(first.code, 0, first.output);
  await writeFile(`${resolveKey(objectKey)}.rekey`, 'left by a run that stopped');
  const after = await sealedValues();
  assert.deepEqual(after.map(({ sealed, purpose }) => newRing.decrypt(sealed, purpose)), before, 'the content is the same');
  for (const { sealed, purpose } of after) {
    assert.throws(() => oldRing.decrypt(sealed, purpose));
  }
  const file = await readFile(resolveKey(objectKey));
  assert.ok(newRing.openBytes(file, purposeOf(objectKey)).equals(image));
  assert.throws(() => oldRing.openBytes(file, purposeOf(objectKey)));
  assert.deepEqual(await otherContent(), other, 'no other field changed');

  // Half finished: one value still has the old key. A second run changes only that one.
  await mongoose.connection.db.collection('payments').updateOne({ _id: item.payment._id }, { $set: { tokenSealed: oldRing.encrypt('kept-token', 'payment.checkout_token') } });
  const second = await run('rekey.js', ['--write'], both);
  assert.match(second.output, / 1 changed now, 0 still need/);
  assert.equal((await run('rekey.js', [], onlyNew)).code, 0);
  assert.match((await run('check-integrity.js', [], onlyNew)).output, /1 proof images/);
  assert.equal(await AuditLog.countDocuments({ action: 'encryption.rekey' }), 2);
});

test('R12: a value that no key opens is reported and left alone', async () => {
  const payments = mongoose.connection.db.collection('payments');
  const { _id } = await payments.findOne();
  const strange = createKeyRing([randomBytes(32)]).encrypt('x', 'payment.checkout_token');
  await payments.updateOne({ _id }, { $set: { tokenSealed: strange } });
  const result = await run('rekey.js', ['--write'], both);
  assert.equal(result.code, 1);
  assert.match(result.output, new RegExp(`No key opens payments ${_id} tokenSealed`));
  assert.match(result.output, /NOT DONE: keep every old key/);
  assert.equal((await payments.findOne({ _id })).tokenSealed, strange);
});

test('R12: hashes stay the same after a key change', async () => {
  const script = "const { keyedHash } = await import('./src/lib/crypto.js'); console.log(keyedHash('reference:1'))";
  const other = await new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...onlyNew } }, (_error, stdout) => resolve(stdout.trim()));
  });
  assert.equal(other, keyedHash('reference:1'));
});
