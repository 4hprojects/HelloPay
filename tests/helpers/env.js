// Import this first in every test: it sets the environment before config loads.
// Each test file runs in its own process and gets its own throwaway database.
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const id = `${process.pid}_${randomBytes(4).toString('hex')}`;
Object.assign(process.env, {
  APP_ENVIRONMENT: 'test',
  APP_BASE_URL: 'http://localhost:4100',
  MONGODB_URI: `mongodb://127.0.0.1:27020/hellopay_test_${id}?replicaSet=rs0&directConnection=true`,
  REDIS_URL: '',
  SESSION_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  EVIDENCE_DIR: path.join(tmpdir(), `hellopay-test-${id}`),
  PAYMENT_LIVE_ENABLED: 'false',
  LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
});
