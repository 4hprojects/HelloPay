// Reads uploaded receipts in a separate process, so a bad image cannot stop checkout.
// Run more than one if needed: each job is leased to a single worker.
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config/index.js';
import { connectDatabase, disconnectDatabase } from './lib/database.js';
import { logger } from './lib/logger.js';
import { startHeartbeat } from './modules/monitoring/monitor.service.js';
import { createEngine } from './modules/ocr/engine.js';
import { checkMissing, enqueueMissing, processNext } from './modules/ocr/ocr.service.js';

const IDLE_MS = 1000;
const stopping = new AbortController();

function shutdown() {
  stopping.abort();
  setTimeout(() => process.exit(1), 10_000).unref(); // the lease returns an unfinished job to the queue
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await connectDatabase(config.mongoUri);
await startHeartbeat('receipts');
const engine = createEngine();
logger.info('receipt worker started', { environment: config.environment, queued: await enqueueMissing(), checked: await checkMissing() });
while (!stopping.signal.aborted) {
  let worked = false;
  try {
    worked = await processNext(engine);
  } catch (error) {
    logger.error('receipt worker error', { name: error.name, errorCode: error.code });
  }
  if (!worked) {
    await sleep(IDLE_MS, null, { signal: stopping.signal }).catch(() => {});
  }
}
await engine.stop();
await disconnectDatabase();
process.exit(0);
