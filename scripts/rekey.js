// Close all encrypted data again with the current ENCRYPTION_KEY, so that old keys can be removed.
// Without --write it only counts. Steps: Replacing the encryption key, in docs/OPERATIONS.md.
// Usage: node scripts/rekey.js [--write] [database evidence-dir]
import mongoose from 'mongoose';
import { useDatabase } from './local-database.js';

const args = process.argv.slice(2);
const write = args[0] === '--write';
useDatabase(write ? args.slice(1) : args);
const { config } = await import('../src/config/index.js');
const { rekey } = await import('../src/modules/monitoring/rekey.js');
await mongoose.connect(config.mongoUri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
const { current, old, changed, unreadable } = await rekey({ write });
await mongoose.disconnect();
for (const item of unreadable) {
  console.error(`No key opens ${item}`);
}
console.log(`${current} already use the current key, ${changed} changed now, ${old} still need an old key, ${unreadable.length} cannot be opened`);
const done = old === 0 && unreadable.length === 0;
console.log(done ? 'PASSED: no stored value needs an old key' : 'NOT DONE: keep every old key');
process.exitCode = done ? 0 : 1;
