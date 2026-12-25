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

const FILE_MAGIC = Buffer.from('HPE1');

/** Open a value with the first key that fits. GCM proves which key is right, so values need no key name. */
function openWith(keys, purpose, { iv, tag, data }) {
  let failure = new Error('No encryption key');
  for (const key of keys) {
    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/** Encryption with a list of keys: the first encrypts, and all can decrypt. */
export function createKeyRing(keys) {
  const close = (buffer, purpose) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, keys[0], iv);
    cipher.setAAD(Buffer.from(purpose));
    const data = Buffer.concat([cipher.update(buffer), cipher.final()]);
    return { iv, tag: cipher.getAuthTag(), data };
  };
  return {
    /** Encrypt a string with AES-256-GCM. `purpose` is authenticated, so values cannot be swapped between fields. */
    encrypt(plaintext, purpose) {
      const { iv, tag, data } = close(Buffer.from(plaintext, 'utf8'), purpose);
      return [CURRENT_VERSION, iv.toString('base64url'), tag.toString('base64url'), data.toString('base64url')].join('.');
    },
    decrypt(payload, purpose) {
      const [version, ...parts] = String(payload).split('.');
      if (Number(version) !== CURRENT_VERSION) {
        throw new Error('Unsupported encryption version');
      }
      const [iv, tag, data] = parts.map((part) => Buffer.from(part, 'base64url'));
      return openWith(keys, purpose, { iv, tag, data }).toString('utf8');
    },
    /** Encrypt a file: magic, 12-byte IV, 16-byte tag, then data. */
    sealBytes(buffer, purpose) {
      const { iv, tag, data } = close(buffer, purpose);
      return Buffer.concat([FILE_MAGIC, iv, tag, data]);
    },
    /** Decrypt a file. Files stored before HP-05 have no magic and are returned as they are: callers check the hash. */
    openBytes(sealed, purpose) {
      if (!sealed.subarray(0, 4).equals(FILE_MAGIC)) {
        return sealed;
      }
      return openWith(keys, purpose, { iv: sealed.subarray(4, 16), tag: sealed.subarray(16, 32), data: sealed.subarray(32) });
    },
  };
}
export const { encrypt, decrypt, sealBytes, openBytes } = createKeyRing(config.encryptionKeys);

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** SHA-256 is suitable only for high-entropy random tokens and file digests, never passwords. */
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A hash that only this service can compute, for finding equal private values without storing them. */
export const keyedHash = (value) => createHmac('sha256', config.hashKey).update(value).digest('hex');
