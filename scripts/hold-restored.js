// Stop a restored copy from sending messages or opening checkouts. Called by restore.sh and staging.sh.
import { useDatabase } from './local-database.js';

if (!process.argv[2]) {
  throw new Error('Name the restored database');
}
if (process.argv[2] !== '--configured') { // staging sets MONGODB_URI to the copy itself
  useDatabase(process.argv.slice(2));
}
const { config } = await import('../src/config/index.js');
const { connectDatabase, disconnectDatabase } = await import('../src/lib/database.js');
const { holdAfterRestore } = await import('../src/modules/monitoring/hold.js');
await connectDatabase(config.mongoUri);
await holdAfterRestore('Restored from a backup');
await disconnectDatabase();
