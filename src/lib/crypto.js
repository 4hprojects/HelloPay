// Adapted from HelloDeploy packages/security (encryption.js, token.js).
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { config } from '../config/index.js';

const ALGORITHM = 'aes-256-gcm';
const CURRENT_VERSION = 1;

/** Encrypt a string with AES-256-GCM. `purpose` is authenticated, so values cannot be swapped between fields. */
export function encrypt(plaintext, purpose) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, config.encryptionKey, iv);
  cipher.setAAD(Buffer.from(purpose));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    CURRENT_VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    data.toString('base64url'),
  ].join('.');
}

export function decrypt(payload, purpose) {
  const [version, iv, tag, data] = String(payload).split('.');
  if (Number(version) !== CURRENT_VERSION) {
    throw new Error('Unsupported encryption version');
  }
  const decipher = createDecipheriv(ALGORITHM, config.encryptionKey, Buffer.from(iv, 'base64url'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** SHA-256 is suitable only for high-entropy random tokens and file digests, never passwords. */
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

const FILE_MAGIC = Buffer.from('HPE1');

/** Encrypt a file: magic, 12-byte IV, 16-byte tag, then data. */
export function sealBytes(buffer, purpose) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, config.encryptionKey, iv);
  cipher.setAAD(Buffer.from(purpose));
  const data = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return Buffer.concat([FILE_MAGIC, iv, cipher.getAuthTag(), data]);
}

/** Decrypt a file. Files stored before HP-05 have no magic and are returned as they are: callers check the hash. */
export function openBytes(sealed, purpose) {
  if (!sealed.subarray(0, 4).equals(FILE_MAGIC)) {
    return sealed;
  }
  const decipher = createDecipheriv(ALGORITHM, config.encryptionKey, sealed.subarray(4, 16), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(sealed.subarray(16, 32));
  return Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
}

/** A hash that only this service can compute, for finding equal private values without storing them. */
export const keyedHash = (value) => createHmac('sha256', config.encryptionKey).update(value).digest('hex');
