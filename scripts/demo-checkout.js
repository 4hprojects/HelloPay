// Create a payment through the real API and print its checkout link.
import { randomUUID } from 'node:crypto';
import { openDemoStore } from './demo-store.js';

const { base, authorization, client, saveOrder, attachPayment } = await openDemoStore();
const order = { orderId: `DEMO-${Date.now()}`, amountMinor: 109_900, currency: 'PHP' };
try {
  await saveOrder(order);
  const response = await fetch(`${base}/api/v1/payments`, {
    method: 'POST',
    headers: { authorization, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({
      ...order,
      description: 'Finisher bundle: shirt and medal',
      customer: { id: 'demo-customer', email: 'customer@example.com' },
      returnUrl: `${base}/`,
    }),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`${body.error.code}: ${body.error.message}`);
  }
  await attachPayment(order.orderId, body.paymentId);
  console.log(`${body.paymentId} is ${body.status}\n${body.checkoutUrl}`);
} finally {
  await client.close();
}
