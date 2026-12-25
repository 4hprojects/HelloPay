import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../../config/index.js';
import { openBytes, sealBytes, sha256 } from '../../lib/crypto.js';

const KEY_PATTERN = /^[a-f0-9]{2}\/[a-f0-9]{48}$/;

export function resolveKey(key) {
  if (!KEY_PATTERN.test(key)) {
    throw new Error('Invalid evidence key');
  }
  return path.join(config.evidenceDir, key);
}
export const purposeOf = (key) => `evidence:${key}`;

/**
 * Private evidence storage on the local disk, outside every served folder and encrypted.
 * A private R2 bucket can replace it behind the same three methods.
 */
export const evidenceStorage = {
  async put(key, buffer) {
    const file = resolveKey(key);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(sealBytes(buffer, purposeOf(key)));
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  get: async (key) => openBytes(await readFile(resolveKey(key)), purposeOf(key)),
  remove: (key) => rm(resolveKey(key), { force: true }),
};

const problem = (code, message) => Object.assign(new Error(message), { code });

/** Read a proof's original image and check that it is exactly what the customer sent. */
export async function readEvidence(proof) {
  let buffer;
  try {
    buffer = await evidenceStorage.get(proof.objectKey);
  } catch (error) {
    throw error.code === 'ENOENT'
      ? problem('EVIDENCE_MISSING', 'Evidence file is missing')
      : problem(error.code ?? 'EVIDENCE_DAMAGED', 'Evidence file could not be opened');
  }
  if (sha256(buffer) !== proof.sha256) {
    throw problem('EVIDENCE_DAMAGED', 'Evidence file does not match its recorded hash');
  }
  return buffer;
}
