// Read-only proof that the financial records agree with each other.
import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { BankTransaction, BankUsagePeriod, CheckoutReservation, counterOf, OPEN_STATES, ReceivingAccount } from '../capacity/capacity.model.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { readEvidence } from '../evidence/storage.js';
import { TransactionAllocation } from '../payments/allocation.model.js';
import { Payment, PaymentEvent } from '../payments/payment.model.js';
import { Refund } from '../review/refund.model.js';

const scope = { environment: config.environment };
const PAID_STATES = ['verified', 'refund_pending', 'partially_refunded', 'refunded', 'disputed', 'reversed'];

/** Each bank month's counters equal the entries and open checkouts they summarize. */
async function checkCounters(add, session) {
  const accounts = await ReceivingAccount.find(scope).session(session).lean();
  const ids = accounts.map((account) => account._id);
  const totals = new Map();
  const count = (accountId, periodKey, field, amount) => {
    const key = `${accountId} ${periodKey}`;
    const entry = totals.get(key) ?? { grossMinor: 0, outgoingMinor: 0, pendingMinor: 0, reservedMinor: 0 };
    entry[field] += amount;
    totals.set(key, entry);
  };
  for await (const item of BankTransaction.find({ accountId: { $in: ids }, voidedAt: null }).session(session).lean().cursor()) {
    count(item.accountId, item.periodKey, item.direction === 'in' ? 'grossMinor' : 'outgoingMinor', item.amountMinor);
  }
  for await (const item of CheckoutReservation.find({ accountId: { $in: ids }, state: { $in: OPEN_STATES } }).session(session).lean().cursor()) {
    count(item.accountId, item.periodKey, counterOf(item.state), item.amountMinor);
  }
  const periods = await BankUsagePeriod.find({ accountId: { $in: ids } }).session(session).lean();
  for (const period of periods) {
    const key = `${period.accountId} ${period.periodKey}`;
    const expected = totals.get(key) ?? { grossMinor: 0, outgoingMinor: 0, pendingMinor: 0, reservedMinor: 0 };
    totals.delete(key);
    const wrong = Object.keys(expected).filter((field) => period[field] !== expected[field]);
    if (wrong.length > 0) {
      const { provider } = accounts.find((account) => account._id.equals(period.accountId));
      add('BANK_COUNTERS', `${provider} ${period.periodKey}`, `${wrong.join(', ')} do not match the entries`);
    }
  }
  for (const key of totals.keys()) {
    add('BANK_COUNTERS', key, 'entries exist for a month without a usage record');
  }
  return periods.length;
}

/** Every paid payment stands on one actual credit of its exact amount, and refunds stay within it. */
async function checkMoney(add, session) {
  const [payments, allocations, refunds] = [
    await Payment.find({ ...scope, $or: [{ state: { $in: PAID_STATES } }, { verifiedAt: { $ne: null } }] }).session(session).lean(),
    await TransactionAllocation.find(scope).session(session).lean(),
    await Refund.find(scope).session(session).lean(),
  ];
  const used = [...allocations.map((item) => item.bankTransactionId), ...refunds.map((item) => item.bankTransactionId).filter(Boolean)];
  const entries = new Map((await BankTransaction.find({ _id: { $in: used } }).session(session).lean()).map((entry) => [String(entry._id), entry]));
  const byPayment = new Map(allocations.map((item) => [String(item.paymentId), item]));
  const good = (entry, direction, amountMinor, currency) =>
    entry && !entry.voidedAt && entry.direction === direction && entry.amountMinor === amountMinor && entry.currency === currency;

  for (const payment of payments) {
    const allocation = byPayment.get(String(payment._id));
    byPayment.delete(String(payment._id));
    if (!allocation || !PAID_STATES.includes(payment.state)) {
      add('PAID_WITHOUT_MONEY', payment.publicId, allocation ? `has a bank credit but is ${payment.state}` : 'is marked paid without a bank credit');
      continue;
    }
    if (allocation.allocatedMinor !== payment.amountMinor || !good(entries.get(String(allocation.bankTransactionId)), 'in', payment.amountMinor, payment.currency)) {
      add('CREDIT_MISMATCH', payment.publicId, 'its bank credit is missing, removed or of another amount');
    }
    const own = refunds.filter((refund) => refund.paymentId.equals(payment._id));
    const sent = own.filter((refund) => refund.state === 'sent');
    const total = sent.reduce((sum, refund) => sum + refund.amountMinor, 0);
    const open = own.some((refund) => refund.state === 'requested');
    const expected = open ? 'refund_pending' : total === 0 ? 'verified' : total === payment.amountMinor ? 'refunded' : 'partially_refunded';
    const reversed = sent.some((refund) => refund.kind === 'reversal');
    const agrees = {
      reversed: reversed && total === payment.amountMinor,
      disputed: !open && !reversed && total < payment.amountMinor,
    }[payment.state] ?? (!reversed && payment.state === expected);
    if (total > payment.amountMinor || !agrees) {
      add('REFUND_STATE', payment.publicId, `is ${payment.state}, but its refunds and reversals say ${reversed ? 'reversed' : expected}`);
    }
    if (sent.some((refund) => !good(entries.get(String(refund.bankTransactionId)), 'out', refund.amountMinor, refund.currency))) {
      add('REFUND_WITHOUT_TRANSFER', payment.publicId, 'has a sent refund without a matching money-out entry');
    }
  }
  for (const allocation of byPayment.values()) {
    add('CREDIT_WITHOUT_PAYMENT', String(allocation.bankTransactionId), 'is used by a payment that is missing or not verified');
  }
  return payments.length;
}

/** Each payment's history is complete and ends in its current state. */
async function checkHistory(add, session) {
  const history = new Map();
  for await (const row of PaymentEvent.aggregate([
    { $sort: { paymentId: 1, sequence: 1 } },
    { $group: { _id: '$paymentId', count: { $sum: 1 }, last: { $last: '$sequence' }, state: { $last: '$toState' } } },
  ]).session(session).allowDiskUse(true).cursor()) {
    history.set(String(row._id), row);
  }
  let checked = 0;
  for await (const payment of Payment.find(scope).select('publicId state version').session(session).lean().cursor()) {
    checked += 1;
    const row = history.get(String(payment._id));
    if (row?.count !== payment.version || row.last !== payment.version || row.state !== payment.state) {
      add('HISTORY_GAP', payment.publicId, 'its history does not lead to its current status');
    }
  }
  return checked;
}

/** Every proof image opens and is exactly what the customer sent. */
async function checkFiles(add) {
  let checked = 0;
  for await (const proof of ProofAttempt.find(scope).lean().cursor()) {
    checked += 1;
    try {
      await readEvidence(proof);
    } catch (error) {
      add('PROOF_FILE', String(proof._id), error.code ?? 'cannot be opened');
    }
  }
  return checked;
}

/** Run all checks on one consistent view of the data. `files` also opens every proof image, which is slow. */
export async function checkIntegrity({ files = false } = {}) {
  let result;
  await withTransaction(async (session) => {
    const problems = [];
    const add = (rule, id, detail) => problems.push({ rule, id, detail });
    const months = await checkCounters(add, session);
    const paid = await checkMoney(add, session);
    const payments = await checkHistory(add, session);
    result = { problems, checked: { months, paid, payments } };
  });
  if (files) {
    result.checked.files = await checkFiles((rule, id, detail) => result.problems.push({ rule, id, detail }));
  }
  return result;
}
