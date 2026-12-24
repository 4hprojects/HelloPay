import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../../config/index.js';

const KEY_PATTERN = /^[a-f0-9]{2}\/[a-f0-9]{48}$/;

function resolveKey(key) {
  if (!KEY_PATTERN.test(key)) {
    throw new Error('Invalid evidence key');
  }
  return path.join(config.evidenceDir, key);
}

/**
 * Private evidence storage on the local disk, outside every served folder.
 * HP-05 replaces it with private R2 behind the same three methods.
 */
export const evidenceStorage = {
  async put(key, buffer) {
    const file = resolveKey(key);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  get: (key) => readFile(resolveKey(key)),
  remove: (key) => rm(resolveKey(key), { force: true }),
};
