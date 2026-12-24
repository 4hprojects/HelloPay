// Shared by the demo scripts: a pretend project with its own database on the development server.
import mongoose from 'mongoose';
import { readFile } from 'node:fs/promises';
import { createReceiver } from '../examples/receiver/receiver.js';

export const DEMO_PORT = 4200;
export const DEMO_WEBHOOK_URL = `http://localhost:${DEMO_PORT}/hellopay/events`;
export const DEMO_SECRET_FILE = 'var/demo-webhook-secret';
const base = process.env.APP_BASE_URL;

const readLocal = (file) =>
  readFile(file, 'utf8').catch(() => {
    throw new Error('Run npm run seed:demo first');
  });

export async function openDemoStore() {
  const [key, secret] = await Promise.all([readLocal('var/demo-key'), readLocal(DEMO_SECRET_FILE)]);
  const authorization = `Bearer ${key}`;
  const client = await new mongoose.mongo.MongoClient(process.env.MONGODB_URI).connect();
  const store = createReceiver({
    client,
    db: client.db('hellopay_demo_store'),
    secrets: [secret],
    projectId: 'demo-store',
    fetchStatus: async (paymentId) => {
      const response = await fetch(`${base}/api/v1/payments/${paymentId}/status`, { headers: { authorization }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        throw new Error(`HelloPay answered ${response.status}`);
      }
      return response.json();
    },
  });
  return { ...store, client, base, authorization };
}
