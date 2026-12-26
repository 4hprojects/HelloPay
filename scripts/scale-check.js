// Measure the slow reads with years of synthetic records: the financial record check, reports and lists.
// Usage: npm run test:scale. Uses its own local database and removes it afterwards. Takes about a minute.
// 60,000 payments is about five years: two banks at PHP 250,000 a month and PHP 1,000 a payment give
// 30,000 paid payments, and one unpaid checkout is added for each.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { useDatabase } from './local-database.js';

const DATABASE = `hellopay_scale_${process.pid}`;
const PAID = 30_000;
const TOTAL = PAID * 2;
const MONTHS = 60;
const PRICE = 100_000;
const LIMITS = { check: 20_000, page: 2_000, year: 5_000 }; // milliseconds
const PAUSE = 1_000; // the web server answers nobody while one step keeps the processor

useDatabase([DATABASE, `var/evidence-${DATABASE}`]);
process.env.APP_ENVIRONMENT = 'development';
const { config } = await import('../src/config/index.js');
const { default: mongoose } = await import('mongoose');
const { connectDatabase, disconnectDatabase } = await import('../src/lib/database.js');
const { AuditLog } = await import('../src/modules/audit/audit.js');
const { BankTransaction, BankUsagePeriod, CheckoutReservation, ReceivingAccount } = await import('../src/modules/capacity/capacity.model.js');
const { capacityOf, ensureAccount } = await import('../src/modules/capacity/capacity.service.js');
const { nextPeriodStart, periodKeyOf, periodStart, toManilaInput } = await import('../src/modules/capacity/period.js');
const { checkIntegrity } = await import('../src/modules/monitoring/integrity.js');
const { TransactionAllocation } = await import('../src/modules/payments/allocation.model.js');
const { Payment, PaymentEvent } = await import('../src/modules/payments/payment.model.js');
const { listMonths } = await import('../src/modules/reports/month.service.js');
const { buildCsv, buildReport, readFilters } = await import('../src/modules/reports/report.service.js');
const { Refund } = await import('../src/modules/review/refund.model.js');
const { REVIEW_STATES } = await import('../src/modules/review/review.service.js');
const { createProject } = await import('../src/modules/projects/project.service.js');

const environment = config.environment;
const id = () => new mongoose.Types.ObjectId();
const results = [];
const failures = [];
async function measure(name, limit, work) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const started = performance.now();
  const value = await work();
  const ms = Math.round(performance.now() - started);
  await new Promise((resolve) => { setTimeout(resolve, 20); }); // let the last pause be counted
  delay.disable();
  const pause = Math.round(delay.max / 1e6);
  results.push({ name, ms, limit, 'longest pause': pause });
  if (pause > PAUSE) {
    failures.push(`${name}: the server stands still for ${pause} ms`);
  }
  if (ms > limit) {
    failures.push(`${name}: ${ms} ms is over ${limit} ms`);
  }
  return value;
}

/** Records as the application would leave them. They are inserted directly, because five years of real steps take hours. */
async function fill() {
  const project = await createProject({ slug: 'scale', name: 'Scale', origins: 'https://scale.example.test', supportEmail: 'help@example.test' }, { actorType: 'system', actorId: 'scale' });
  const accounts = [await ensureAccount('maribank'), await ensureAccount('cimb')];
  const months = [periodKeyOf(new Date())];
  while (months.length < MONTHS) {
    months.unshift(periodKeyOf(new Date(periodStart(months[0]) - 1)));
  }
  const totals = new Map();
  const add = (account, key, field, amount) => {
    const name = `${account._id} ${key}`;
    const row = totals.get(name) ?? { accountId: account._id, periodKey: key, grossMinor: 0, outgoingMinor: 0, pendingMinor: 0, reservedMinor: 0, closed: key !== months.at(-1), version: 1 };
    row[field] += amount;
    totals.set(name, row);
  };
  const models = [Payment, PaymentEvent, BankTransaction, TransactionAllocation, CheckoutReservation, Refund, AuditLog];
  for (let start = 0; start < TOTAL; start += 5_000) {
    const batch = new Map(models.map((model) => [model, []]));
    for (let index = start; index < Math.min(TOTAL, start + 5_000); index += 1) {
      const key = months[Math.floor((index / TOTAL) * MONTHS)];
      const [from, to] = [periodStart(key).getTime(), Math.min(nextPeriodStart(key).getTime(), Date.now())];
      const at = new Date(from + ((index * 7919) % 1000) / 1000 * (to - from));
      const [account, paymentId, entryId] = [accounts[index % 4 < 2 ? 0 : 1], id(), id()];
      const paid = index % 2 === 0;
      const refunded = paid && index % 40 === 0;
      const state = refunded ? 'refunded' : paid ? 'verified' : 'expired';
      const steps = paid ? ['awaiting_payment', 'proof_submitted', 'processing', 'pending_manual_verification', 'verified'] : ['awaiting_payment', 'expired'];
      if (refunded) {
        steps.push('refund_pending', 'refunded');
      }
      const base = { projectId: project._id, currency: 'PHP', createdAt: at, updatedAt: at };
      batch.get(Payment).push({ ...base, environment, _id: paymentId, publicId: `HP-S${index}`, orderId: `S-${index}`, description: 'Scale', amountMinor: PRICE, customer: { id: `c${index}`, email: `c${index % 5000}@example.test` }, returnUrl: 'https://scale.example.test/', idempotencyKey: `scale-${index}`, requestHash: 'x', tokenHash: `t${index}`, tokenSealed: 'x', state, version: steps.length, holdsOrder: false, methodId: null, qrShownAt: at, expiresAt: at, proofAttempts: paid ? 1 : 0, customerMessage: null, verifiedAt: paid ? at : null });
      steps.forEach((toState, step) => batch.get(PaymentEvent).push({ eventId: `e${index}-${step}`, paymentId, projectId: project._id, sequence: step + 1, fromState: steps[step - 1] ?? null, toState, actorType: 'system', actorId: null, reason: null, createdAt: at }));
      batch.get(AuditLog).push({ environment, actorType: 'user', actorId: `u${index % 5}`, action: `scale.${index % 20}`, outcome: 'success', entityType: 'payment', entityId: `HP-S${index}`, createdAt: at });
      batch.get(CheckoutReservation).push({ paymentId, accountId: account._id, periodKey: key, amountMinor: PRICE, state: paid ? 'matched' : 'released', expiresAt: at, bankTransactionId: paid ? entryId : null, closedAt: at, createdAt: at, updatedAt: at });
      if (!paid) {
        continue;
      }
      const money = { accountId: account._id, amountMinor: PRICE, currency: 'PHP', receiptAt: at, periodKey: key, bankReference: null, referenceKey: null, note: null, source: 'manual', recordedBy: 'scale', classification: 'checkout', voidedAt: null, voidedBy: null, voidReason: null, version: 1, createdAt: at, updatedAt: at };
      batch.get(BankTransaction).push({ ...money, _id: entryId, direction: 'in' });
      batch.get(TransactionAllocation).push({ environment, paymentId, bankTransactionId: entryId, allocatedMinor: PRICE, currency: 'PHP', approvedBy: 'scale', createdAt: at });
      add(account, key, 'grossMinor', PRICE);
      if (refunded) {
        const outId = id();
        batch.get(BankTransaction).push({ ...money, _id: outId, direction: 'out' });
        batch.get(Refund).push({ ...base, environment, paymentId, kind: 'refund', amountMinor: PRICE, reason: 'Scale', destination: 'Bank 0000', requestedBy: 'scale', state: 'sent', bankTransactionId: outId, closedBy: 'scale', closedAt: at });
        add(account, key, 'outgoingMinor', PRICE);
      }
    }
    await Promise.all([...batch].filter(([, documents]) => documents.length).map(([model, documents]) => model.collection.insertMany(documents, { ordered: false })));
  }
  await BankUsagePeriod.collection.deleteMany({});
  await BankUsagePeriod.collection.insertMany([...totals.values()]);
  await ReceivingAccount.updateMany({}, { reconciledThrough: new Date() });
}

try {
  await connectDatabase(config.mongoUri);
  const started = performance.now();
  await fill();
  console.log(`${TOTAL} payments and ${await PaymentEvent.estimatedDocumentCount()} history rows written in ${Math.round((performance.now() - started) / 1000)} s`);

  const { problems, checked } = await measure('Financial record check', LIMITS.check, () => checkIntegrity());
  if (problems.length || checked.paid !== PAID) {
    throw new Error(`The synthetic records are not correct: ${JSON.stringify(problems.slice(0, 3))} ${JSON.stringify(checked)}`);
  }
  const user = { roles: [{ role: 'super_admin' }] };
  const today = toManilaInput(new Date()).slice(0, 10);
  const lastYear = toManilaInput(new Date(Date.now() - 364 * 86_400_000)).slice(0, 10);
  const month = await readFilters({}, user);
  const year = await readFilters({ from: lastYear, to: today }, user);
  await measure('Report, this month', LIMITS.page, () => buildReport(month));
  await measure('Report, one year', LIMITS.year, () => buildReport(year));
  await measure('Payments file, one year', LIMITS.year, () => buildCsv('payments', year));
  await measure('Bank file, one year', LIMITS.year, () => buildCsv('bank', year));
  await measure('Month end list', LIMITS.page, () => listMonths());
  await measure('Bank capacity', LIMITS.page, () => capacityOf('maribank'));
  await measure('Payments list', LIMITS.page, () => Payment.find({ environment }).sort({ _id: -1 }).limit(26).lean());
  await measure('Payments of one email', LIMITS.page, () => Payment.find({ environment, 'customer.email': 'c7@example.test' }).sort({ _id: -1 }).limit(26).lean());
  await measure('Payments of one old day', LIMITS.page, () => Payment.find({ environment, createdAt: { $gte: periodStart('2023-01'), $lt: new Date(periodStart('2023-01').getTime() + 86_400_000) } }).sort({ _id: -1 }).limit(26).lean());
  await measure('Payments with a rare status', LIMITS.page, () => Payment.find({ environment, state: 'disputed' }).sort({ _id: -1 }).limit(26).lean());
  await measure('Queue count', LIMITS.page, () => Payment.countDocuments({ environment, state: { $in: REVIEW_STATES } }));
  await measure('Audit actions', LIMITS.page, () => AuditLog.distinct('action', { environment }));
  await measure('Audit log of one person', LIMITS.page, () => AuditLog.find({ environment, actorType: 'user', actorId: 'u3' }).sort({ _id: -1 }).limit(101).lean());
  await measure('Audit log of one item', LIMITS.page, () => AuditLog.find({ environment, entityId: 'HP-S7' }).sort({ _id: -1 }).limit(101).lean());
  console.table(results);
} catch (error) {
  failures.push(error.message);
} finally {
  if (mongoose.connection.name === DATABASE) {
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
}
console.log(failures.length ? `FAILED\n${failures.join('\n')}` : 'PASSED: every read is within its limit');
process.exitCode = failures.length ? 1 : 0;
