// Replace the encryption key: close every stored value and proof image again with the current key.
// This is the only place that changes records in append-only collections. It uses the driver directly,
// touches only the sealed fields listed here, and never changes what they contain.
import { open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { createKeyRing } from '../../lib/crypto.js';
import { writeAudit } from '../audit/audit.js';
import { purposeOf, resolveKey } from '../evidence/storage.js';

/** Every encrypted field: collection, path and purpose. A test compares this list with the models. */
export const SEALED_FIELDS = Object.freeze([
  ['users', 'mfa.secret', 'user.mfa'],
  ['projects', 'webhook.secretSealed', 'project.webhook_secret'],
  ['projects', 'webhook.previousSealed', 'project.webhook_secret'],
  ['payments', 'tokenSealed', 'payment.checkout_token'],
  ['ocr_results', 'contentSealed', 'ocr.content'],
  ['proof_checks', 'parsedSealed', 'proof.parsed'],
  ['email_outbox', 'contentSealed', 'email.content'],
]);

const [currentKey] = config.encryptionKeys;
const current = createKeyRing([currentKey]);
const every = createKeyRing(config.encryptionKeys);
const opens = (work) => {
  try {
    return work();
  } catch {
    return null;
  }
};
const at = (document, field) => field.split('.').reduce((value, name) => value?.[name], document);

async function rekeyField([collection, field, purpose], write, count) {
  const records = mongoose.connection.db.collection(collection);
  for await (const document of records.find({ [field]: { $type: 'string' } }, { projection: { [field]: 1 } }).sort({ _id: 1 })) {
    const sealed = at(document, field);
    if (opens(() => current.decrypt(sealed, purpose)) !== null) {
      count.current += 1;
      continue;
    }
    const plain = opens(() => every.decrypt(sealed, purpose));
    if (plain === null) {
      count.unreadable.push(`${collection} ${document._id} ${field}`);
      continue;
    }
    if (!write) {
      count.old += 1;
      continue;
    }
    // Only if nobody changed it since: a newer value is already closed with the current key.
    await records.updateOne({ _id: document._id, [field]: sealed }, { $set: { [field]: current.encrypt(plain, purpose) } }, { writeConcern: { w: 'majority' } });
    count.changed += 1;
  }
}

async function rekeyFile(key, write, count) {
  const file = resolveKey(key);
  const purpose = purposeOf(key);
  const sealed = await readFile(file).catch(() => null);
  const plain = sealed && opens(() => every.openBytes(sealed, purpose));
  if (!plain) {
    count.unreadable.push(`proof image ${key}`);
    return;
  }
  // An image from before HP-05 is not encrypted, so it does not depend on any key.
  if (plain === sealed || opens(() => current.openBytes(sealed, purpose))) {
    count.current += 1;
    return;
  }
  if (!write) {
    count.old += 1;
    return;
  }
  // Write a complete new file beside the old one, then swap them. A stop in between leaves the old one.
  const next = `${file}.rekey`;
  const handle = await open(next, 'w', 0o600);
  try {
    await handle.writeFile(current.sealBytes(plain, purpose));
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (!current.openBytes(await readFile(next), purpose).equals(plain)) {
    throw new Error(`The new copy of ${key} is not correct. The old one is unchanged`);
  }
  await rename(next, file);
  const folder = await open(path.dirname(file), 'r');
  await folder.sync().finally(() => folder.close());
  count.changed += 1;
}

/**
 * Count what still needs an old key, and with `write` close it again with the current one.
 * It can stop at any moment and be started again: finished values are skipped.
 */
export async function rekey({ write = false } = {}) {
  const count = { current: 0, old: 0, changed: 0, unreadable: [] };
  for (const field of SEALED_FIELDS) {
    await rekeyField(field, write, count);
  }
  const proofs = mongoose.connection.db.collection('proof_attempts');
  for await (const { objectKey } of proofs.find({}, { projection: { objectKey: 1 } }).sort({ _id: 1 })) {
    await rekeyFile(objectKey, write, count);
  }
  if (write) {
    await writeAudit({ actorType: 'system', action: 'encryption.rekey', entityType: 'system', entityId: config.environment, after: { changed: count.changed, already: count.current, unreadable: count.unreadable.length } });
  }
  return count;
}
