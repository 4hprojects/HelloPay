// T35: measure checkout speed, the first project update and the receipt worker, with synthetic data.
// Usage: npm run test:load. Uses its own local database and removes it afterwards. Takes about a minute.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { cpus } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import sharp from 'sharp';
import { useDatabase } from './local-database.js';

const DATABASE = `hellopay_load_${process.pid}`;
const PORT = 4290;
const BASE = `http://localhost:${PORT}`;
const CUSTOMERS = 60;
const TOGETHER = 20; // customers acting at the same moment
const PROOFS = 24;
const APPROVALS = 20;

// Drawn before the app loads, because the app blocks SVG for the whole process.
const receiptImage = (index) => {
  const lines = ['Sample Wallet', 'Transfer successful', `Amount PHP ${(1000 + index).toFixed(2)}`, `Ref No. LOAD${randomBytes(4).toString('hex').toUpperCase()}`, 'To Sample Payee'];
  const text = lines.map((line, row) => `<text x="60" y="${220 + row * 110}" font-size="44" font-family="sans-serif">${line}</text>`).join('');
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"><rect width="100%" height="100%" fill="white"/>${text}</svg>`)).png().toBuffer();
};
const images = await Promise.all(Array.from({ length: PROOFS }, (_unused, index) => receiptImage(index)));

useDatabase([DATABASE, `var/evidence-${DATABASE}`]);
// Database 1 of the local Redis, so normal use on this machine does not share these counters.
Object.assign(process.env, { PORT: String(PORT), APP_BASE_URL: BASE, REDIS_URL: 'redis://127.0.0.1:6380/1', APP_ENVIRONMENT: 'development' });

const { config } = await import('../src/config/index.js');
const { connectDatabase, disconnectDatabase } = await import('../src/lib/database.js');
const { default: mongoose } = await import('mongoose');
const { ensureAccount, reconcile, recordTransaction } = await import('../src/modules/capacity/capacity.service.js');
const { OcrJob } = await import('../src/modules/ocr/ocr.model.js');
const { Payment } = await import('../src/modules/payments/payment.model.js');
const { createProject, issueCredential } = await import('../src/modules/projects/project.service.js');
const { PaymentMethod } = await import('../src/modules/providers/method.model.js');
const { approvePayment, REVIEW_STATES } = await import('../src/modules/review/review.service.js');
const { configureWebhook } = await import('../src/modules/webhooks/webhook.service.js');

const actor = { actorType: 'system', actorId: 'load-test' };
const children = [];
const arrivals = new Map();
const results = [];
const failures = [];
const percentile = (values, part) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * part) - 1)];
const show = (name, values, target) => {
  const p95 = percentile(values, 0.95);
  results.push([name, values.length, Math.round(percentile(values, 0.5)), Math.round(p95), Math.round(Math.max(...values)), target ?? '']);
  if (target && p95 > target) {
    failures.push(`${name}: p95 ${Math.round(p95)} ms is over ${target} ms`);
  }
};

async function call(times, path, options = {}, expected = 200) {
  const started = performance.now();
  const response = await fetch(path.startsWith('http') ? path : `${BASE}${path}`, { redirect: 'manual', ...options });
  const body = await response.text();
  times.push(performance.now() - started);
  if (response.status !== expected) {
    throw new Error(`${options.method ?? 'GET'} answered ${response.status}, expected ${expected}: ${body.slice(0, 200)}`);
  }
  return body;
}

/** Run `work` for every item with a fixed number at the same time. */
async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) {
      await work(queue.shift());
    }
  }));
}

function start(file) {
  children.push(spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'inherit'], env: process.env }));
  return children.at(-1);
}

const receiver = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
    const event = JSON.parse(Buffer.concat(chunks));
    if (event.type === 'payment.verified') {
      arrivals.set(event.paymentId, Date.now());
    }
    res.writeHead(200).end();
  });
});

try {
  // All customers share one address here, so start with empty request limits. Only this test uses database 1.
  const redis = new Redis(process.env.REDIS_URL);
  await redis.flushdb();
  redis.disconnect();
  await connectDatabase(config.mongoUri);
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const project = await createProject({ slug: 'load-shop', name: 'Load Shop', origins: BASE, supportEmail: 'support@example.com' }, actor);
  await configureWebhook(project._id, { url: `http://localhost:${receiver.address().port}/events`, reason: 'Local load test' }, actor);
  await PaymentMethod.create({ environment: config.environment, provider: 'maribank', currency: 'PHP', displayName: 'MariBank', maskedAccount: '0000', payeeName: 'Sample Payee', enabled: true, projectIds: [project._id] });
  await ensureAccount('maribank');
  await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 0 }, actor, new Date());
  const { key } = await issueCredential(project, { label: 'load', scopes: ['payments:create', 'payments:read', 'payments:cancel'] }, actor);
  const method = await PaymentMethod.findOne({ provider: 'maribank' });

  start('src/server.js');
  start('src/notifier.js');
  for (let tries = 0; !(await fetch(`${BASE}/readyz`).then((response) => response.ok, () => false)); tries += 1) {
    if (tries > 80) {
      throw new Error('The server did not start');
    }
    await sleep(250);
  }

  // 1. Customers open, look at and choose, all at once.
  const times = { create: [], open: [], choose: [], qr: [], status: [], proof: [] };
  const customers = Array.from({ length: CUSTOMERS }, (_unused, index) => ({ index }));
  await pool(customers, TOGETHER, async (customer) => {
    const created = JSON.parse(await call(times.create, '/api/v1/payments', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'idempotency-key': `load-${customer.index}-${process.pid}`, 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: `LOAD-${customer.index}`, description: 'Load test', amountMinor: 100_000 + customer.index * 100, currency: 'PHP', customer: { id: `c${customer.index}`, email: `c${customer.index}@example.com` }, returnUrl: `${BASE}/` }),
    }, 201));
    Object.assign(customer, { id: created.paymentId, path: new URL(created.checkoutUrl).pathname });
    await call(times.open, customer.path);
    await call(times.choose, `${customer.path}/method`, { method: 'POST', body: new URLSearchParams({ method: String(method._id) }) }, 303);
    for (let look = 0; look < 4; look += 1) {
      await call(times.open, customer.path);
      await call(times.status, `${customer.path}/status`);
    }
    await call(times.qr, `${customer.path}/qr.png`);
  });

  // 2. A burst of large receipts, first without the worker so that the queue is full when it starts.
  const senders = customers.slice(0, PROOFS);
  await pool(senders, TOGETHER, async (customer) => {
    const form = new FormData();
    form.append('reference', `LOAD ${customer.index} ${process.pid}`);
    form.append('proof', new Blob([images[customer.index]], { type: 'image/png' }), 'receipt.png');
    await call(times.proof, `${customer.path}/proofs`, { method: 'POST', headers: { accept: 'application/json' }, body: form }, 201);
  });
  const queued = await OcrJob.countDocuments({ state: { $ne: 'done' } });
  const readingFrom = Date.now();
  start('src/worker.js');
  // Checkout must stay fast while receipts are being read.
  const busy = [];
  while ((await OcrJob.countDocuments({ state: { $in: ['done', 'failed'] } })) < PROOFS) {
    await pool(customers.slice(PROOFS, PROOFS + 12), 12, (customer) => call(busy, customer.path));
    if (Date.now() - readingFrom > 60_000) {
      throw new Error('Receipts were not read within a minute');
    }
    await sleep(700);
  }
  const readingMs = Date.now() - readingFrom;

  // 3. Approve quickly, one after another as a person would, and time the first update.
  const approved = new Map();
  for (const { id } of senders.slice(0, APPROVALS)) {
    const payment = await Payment.findOne({ publicId: id, state: { $in: REVIEW_STATES } });
    if (!payment) {
      throw new Error(`${id} did not reach review`);
    }
    const credit = await recordTransaction('maribank', { direction: 'in', amountMinor: payment.amountMinor, receiptAt: new Date(), reference: '', note: '', classification: 'unknown', confirmedDistinct: true }, actor);
    await approvePayment({ paymentId: payment._id, version: payment.version, creditId: credit._id, reason: 'Synthetic load test credit', codeConfirmed: true }, actor);
    approved.set(id, Date.now());
  }
  for (let tries = 0; arrivals.size < APPROVALS && tries < 100; tries += 1) {
    await sleep(200);
  }
  if (arrivals.size < APPROVALS) {
    throw new Error(`Only ${arrivals.size} of ${APPROVALS} updates arrived`);
  }

  show('Create payment (API)', times.create);
  show('Open checkout page', times.open, 2000);
  show('Choose method and reserve', times.choose, 2000);
  show('Show QR image', times.qr, 2000);
  show('Status check', times.status, 2000);
  show('Send receipt', times.proof);
  show('Open checkout while reading receipts', busy, 2000);
  show('Approval to project update', [...approved].map(([id, at]) => Math.max(0, arrivals.get(id) - at)), 10_000);
  console.log(`${CUSTOMERS} customers, ${TOGETHER} at once, on a computer with ${cpus().length} processors that ran everything. Milliseconds.`);
  console.table(results.map(([step, count, p50, p95, max, target]) => ({ step, count, p50, p95, max, target })));
  console.log(`Receipt worker: ${queued} waiting receipts read in ${(readingMs / 1000).toFixed(1)} s, ${(readingMs / 1000 / PROOFS).toFixed(2)} s each, about ${Math.floor(3_600_000 / (readingMs / PROOFS))} an hour with one worker.`);
} catch (error) {
  failures.push(error.message);
} finally {
  await Promise.all(children.map((child) => new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
  })));
  receiver.close();
  if (mongoose.connection.name === DATABASE) {
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
  await rm(config.evidenceDir, { recursive: true, force: true });
}
console.log(failures.length ? `FAILED\n- ${failures.join('\n- ')}` : 'PASSED: every target was met');
process.exit(failures.length ? 1 : 0);
