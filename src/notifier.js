// Sends queued project updates and customer emails, and closes checkouts whose time has passed.
// Run more than one if needed: each update and email is leased to a single worker.
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config/index.js';
import { connectDatabase, disconnectDatabase } from './lib/database.js';
import { logger } from './lib/logger.js';
import { startHeartbeat, startMonitor } from './modules/monitoring/monitor.service.js';
import { expireOverdue } from './modules/payments/payment.service.js';
import { sendNextEmail } from './modules/email/email.service.js';
import { createMockProvider } from './modules/email/mock-provider.js';
import { attemptDelivery, claimDelivery } from './modules/webhooks/webhook.service.js';

const IDLE_MS = 1000;
const EXPIRY_MS = 30_000;
const PARALLEL = 5; // one per project, so a slow project cannot hold up the others
const stopping = new AbortController();
const { signal } = stopping;
const pause = (ms) => sleep(ms, null, { signal }).catch(() => {});
const report = (error) => logger.error('notification worker error', { name: error.name, errorCode: error.code });

function shutdown() {
  stopping.abort();
  setTimeout(() => process.exit(1), 15_000).unref(); // the lease returns an unfinished update to the queue
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

async function sendUpdates() {
  const running = new Map();
  while (!signal.aborted) {
    const delivery = running.size < PARALLEL ? await claimDelivery([...running.keys()]).catch(report) : null;
    if (delivery) {
      const project = String(delivery.projectId);
      running.set(project, attemptDelivery(delivery).catch(report).finally(() => running.delete(project)));
    } else {
      await Promise.race([pause(IDLE_MS), ...running.values()]);
    }
  }
  await Promise.all(running.values());
}

async function sendEmails() {
  const provider = createMockProvider({ report: true });
  while (!signal.aborted) {
    const result = await sendNextEmail(provider).catch(report);
    const more = result && !['idle', 'blocked', 'usage'].includes(result);
    await pause(more ? 200 : IDLE_MS); // five a second: half of what the provider allows the whole account
  }
}

async function closeExpired() {
  while (!signal.aborted) {
    await expireOverdue().catch(report);
    await pause(EXPIRY_MS);
  }
}

await connectDatabase(config.mongoUri);
await startHeartbeat('notifier');
startMonitor();
logger.info('notification worker started', { environment: config.environment });
await Promise.all([sendUpdates(), sendEmails(), closeExpired()]);
await disconnectDatabase();
process.exit(0);
