// Prove that the financial records and proof images agree. Only reads: it creates nothing.
// Without arguments it checks the database that .env names.
// Usage: npm run db:check [-- database [evidence-dir]]
import mongoose from 'mongoose';
import { useDatabase } from './local-database.js';

useDatabase(process.argv.slice(2));
const { config } = await import('../src/config/index.js');
const { checkIntegrity } = await import('../src/modules/monitoring/integrity.js');
// Not connectDatabase: that also creates collections and indexes.
await mongoose.connect(config.mongoUri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
const { problems, checked } = await checkIntegrity({ files: true });
await mongoose.disconnect();
for (const { rule, id, detail } of problems) {
  console.error(`${rule} ${id}: ${detail}`);
}
if (checked.payments === 0) {
  console.error('FAILED: this database has no payments, so nothing was proven');
  process.exit(1);
}
console.log(`${problems.length ? 'FAILED' : 'PASSED'}: ${checked.payments} payments, ${checked.paid} paid, ${checked.months} bank months, ${checked.files} proof images, ${problems.length} problems`);
process.exitCode = problems.length ? 1 : 0;
