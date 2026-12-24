// Create a payment through the real API and print its checkout link.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const base = process.env.APP_BASE_URL;
const key = await readFile('var/demo-key', 'utf8').catch(() => {
  throw new Error('Run npm run seed:demo first');
});
const response = await fetch(`${base}/api/v1/payments`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
  body: JSON.stringify({
    orderId: `DEMO-${Date.now()}`,
    description: 'Finisher bundle: shirt and medal',
    amountMinor: 109_900,
    currency: 'PHP',
    customer: { id: 'demo-customer', email: 'customer@example.com' },
    returnUrl: `${base}/`,
  }),
});
const body = await response.json();
if (!response.ok) {
  throw new Error(`${body.error.code}: ${body.error.message}`);
}
console.log(`${body.paymentId} is ${body.status}\n${body.checkoutUrl}`);
