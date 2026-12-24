import { Redis } from 'ioredis';
import { createApp } from './app.js';
import { config } from './config/index.js';
import { connectDatabase, disconnectDatabase } from './lib/database.js';
import { logger } from './lib/logger.js';
import { startMonitor } from './modules/monitoring/monitor.service.js';

const redis = config.redisUrl ? new Redis(config.redisUrl, { maxRetriesPerRequest: 2, commandTimeout: 2000 }) : null;
redis?.on('error', (error) => logger.error('redis error', { message: error.message }));

await connectDatabase(config.mongoUri); // the session store needs an open connection
const app = createApp({ redis });
const server = app.listen(config.port, config.host, (error) => {
  if (error) {
    logger.error('could not start', { message: error.message });
    process.exit(1);
  }
  logger.info('HelloPay started', { url: config.baseUrl, environment: config.environment });
});

startMonitor(); // here too: a stopped worker cannot report itself

function shutdown() {
  server.close(async () => {
    await disconnectDatabase();
    redis?.disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
