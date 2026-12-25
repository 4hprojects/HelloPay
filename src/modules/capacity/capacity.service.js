import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey } from '../../lib/errors.js';
import { formatMoney } from '../../lib/present.js';
import { writeAudit } from '../audit/audit.js';
import { demandCode } from '../auth/auth.service.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { TransactionAllocation } from '../payments/allocation.model.js';
import { Payment } from '../payments/payment.model.js';
import { expireIfDue } from '../payments/payment.service.js';
import { PAID_STATES } from '../payments/states.js';
import {
  BankReconciliation,
  BankTransaction,
  BankUsagePeriod,
  CheckoutReservation,
  counterOf,
  OPEN_STATES,
  POLICY_CAP_MINOR,
  MAX_STALE_HOURS,
  ReceivingAccount,
} from './capacity.model.js';
import { periodKeyOf, periodStart } from './period.js';
import { Refund } from '../review/refund.model.js';
import { referenceKeyOf } from '../validation/reference.js';

const refuse = (status, code, message) => new AppError(status, code, message);

export const usedMinor = (period) => period.grossMinor + period.pendingMinor + period.reservedMinor;

const availableMinor = (account, period) =>
  Math.max(0, account.capMinor - account.bufferMinor - usedMinor(period));

/** Fresh means recent and from this month: a new month stays closed until it is reconciled. */
export function isFresh(account, now) {
  const through = account.reconciledThrough;
  return (
    Boolean(through) &&
    !account.needsCheck &&
    now - through <= account.staleHours * 60 * 60_000 &&
    through >= periodStart(periodKeyOf(now))
  );
}

/** Find a bank's account, creating it with the policy defaults. It starts unreconciled, so closed. */
export async function ensureAccount(provider) {
  const scope = { environment: config.environment, provider, currency: 'PHP' };
  const existing = await ReceivingAccount.findOne(scope);
  if (existing) {
    return existing;
  }
  try {
    return await ReceivingAccount.create(scope);
  } catch (error) {
    if (isDuplicateKey(error)) {
      return ReceivingAccount.findOne(scope);
    }
    throw error;
  }
}

/**
 * Make sure this month's record exists. Opening a month moves every open amount into it,
 * because that money could still arrive now, and closes the older records.
 */
export async function ensurePeriod(accountId, now) {
  const periodKey = periodKeyOf(now);
  const existing = await BankUsagePeriod.findOne({ accountId, periodKey });
  if (existing) {
    return existing;
  }
  try {
    return await withTransaction(async (session) => {
      const older = { accountId, periodKey: { $lt: periodKey } };
      // Write the old records first: a reservation racing with the month change then conflicts and retries.
      await BankUsagePeriod.updateMany(older, { $set: { closed: true, pendingMinor: 0, reservedMinor: 0 }, $inc: { version: 1 } }, { session });
      const open = await CheckoutReservation.find({ ...older, state: { $in: OPEN_STATES } }).session(session).lean();
      await CheckoutReservation.updateMany({ _id: { $in: open.map((item) => item._id) } }, { $set: { periodKey } }, { session });
      const counters = { pendingMinor: 0, reservedMinor: 0 };
      for (const item of open) {
        counters[counterOf(item.state)] += item.amountMinor;
      }
      const [created] = await BankUsagePeriod.create([{ accountId, periodKey, ...counters }], { session });
      if (open.length > 0) {
        await writeAudit(
          { actorType: 'system', action: 'capacity.month_opened', entityType: 'receiving_account', entityId: String(accountId), after: { periodKey, carried: open.length, ...counters } },
          session,
        );
      }
      return created;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      return BankUsagePeriod.findOne({ accountId, periodKey });
    }
    throw error;
  }
}

async function adjust(accountId, periodKey, increments, session) {
  const result = await BankUsagePeriod.updateOne(
    { accountId, periodKey },
    { $inc: { ...increments, version: 1 } },
    { session },
  );
  if (result.modifiedCount !== 1) {
    throw new Error('Bank usage record is missing');
  }
}

/** Current numbers for one bank, and whether it can take a new checkout of `amountMinor`. */
export async function capacityOf(provider, { now = new Date(), amountMinor = 1 } = {}) {
  const account = await ensureAccount(provider);
  const period = await ensurePeriod(account._id, now);
  const available = availableMinor(account, period);
  const fresh = isFresh(account, now);
  const usedPercent = account.capMinor > 0 ? Math.floor((usedMinor(period) / account.capMinor) * 100) : 100;
  return { account, period, available, fresh, usedPercent, accepts: !account.paused && fresh && available >= amountMinor };
}

export const openReservation = (paymentId, accountId, session = null) =>
  CheckoutReservation.findOne({ paymentId, accountId, state: { $in: OPEN_STATES } }).session(session);

/** True once an actual credit is matched to the payment, at any bank. It may not be verified yet. */
export const hasMatchedCredit = async (paymentId, session = null) =>
  Boolean(await CheckoutReservation.exists({ paymentId, state: 'matched' }).session(session));

/**
 * Reserve room for a payment before its QR is shown. Must run in the caller's transaction,
 * after `ensurePeriod`. The conditional update is what prevents two checkouts from
 * together passing the cap.
 */
export async function reserve({ payment, account, expiresAt, now }, session) {
  // Its money already counts as gross. More room would count it twice, and a new QR invites a second transfer.
  if (await hasMatchedCredit(payment._id, session)) {
    throw refuse(409, 'MONEY_BEING_CHECKED', 'A transfer for this payment is already being checked. Do not pay again. Send your proof below.');
  }
  // Every earlier QR of this payment keeps its room: the customer could still pay it.
  await CheckoutReservation.updateOne(
    { paymentId: payment._id, state: 'active', accountId: { $ne: account._id } },
    { $set: { state: 'held' } },
    { session },
  );
  const existing = await openReservation(payment._id, account._id, session);
  if (existing) {
    if (existing.state === 'held') {
      await CheckoutReservation.updateOne({ _id: existing._id }, { $set: { state: 'active' } }, { session });
    }
    return;
  }

  const current = await ReceivingAccount.findById(account._id).session(session);
  if (current.paused || !isFresh(current, now)) {
    throw refuse(409, 'METHOD_UNAVAILABLE', 'That method is not available right now. Choose another one.');
  }
  const limit = current.capMinor - current.bufferMinor;
  const periodKey = periodKeyOf(now);
  const period = await BankUsagePeriod.findOneAndUpdate(
    {
      accountId: account._id,
      periodKey,
      closed: false,
      $expr: { $lte: [{ $add: ['$grossMinor', '$pendingMinor', '$reservedMinor', payment.amountMinor] }, limit] },
    },
    { $inc: { reservedMinor: payment.amountMinor, version: 1 } },
    { session },
  );
  if (!period) {
    throw refuse(409, 'METHOD_UNAVAILABLE', 'That method is not available right now. Choose another one.');
  }
  await CheckoutReservation.create(
    [{ paymentId: payment._id, accountId: account._id, periodKey, amountMinor: payment.amountMinor, state: 'active', expiresAt }],
    { session },
  );
}

/**
 * Move a payment's amount from reserved to pending when proof arrives.
 * Late proof after a release adds it back, even past the cap: the money may already be there.
 */
export async function markPending({ payment, account, now }, session) {
  const reservation = await openReservation(payment._id, account._id, session);
  if (reservation) {
    if (reservation.state !== 'pending') {
      await adjust(account._id, reservation.periodKey, { reservedMinor: -reservation.amountMinor, pendingMinor: reservation.amountMinor }, session);
      await CheckoutReservation.updateOne({ _id: reservation._id }, { $set: { state: 'pending' } }, { session });
    }
    return;
  }
  if (await CheckoutReservation.exists({ paymentId: payment._id, accountId: account._id, state: 'matched' }).session(session)) {
    return; // the credit is already counted as gross
  }
  const periodKey = periodKeyOf(now);
  await adjust(account._id, periodKey, { pendingMinor: payment.amountMinor }, session);
  await CheckoutReservation.create(
    [{ paymentId: payment._id, accountId: account._id, periodKey, amountMinor: payment.amountMinor, state: 'pending', expiresAt: payment.expiresAt }],
    { session },
  );
}

/** Replace a payment's open amount with the actual credit. This counts money; it does not verify the payment. */
export async function matchCredit(transaction, paymentPublicId, session) {
  const payment = await Payment.findOne({ environment: config.environment, publicId: String(paymentPublicId ?? '').trim().toUpperCase() }).session(session);
  const reservations = payment
    ? await CheckoutReservation.find({ paymentId: payment._id, accountId: transaction.accountId }).sort({ _id: -1 }).session(session)
    : [];
  if (reservations.length === 0) {
    throw refuse(422, 'PAYMENT_NOT_FOUND', 'No checkout with that Payment ID used this bank.');
  }
  if (reservations.some((item) => item.state === 'matched')) {
    throw refuse(409, 'ALREADY_MATCHED', 'That payment already has a credit. Record this one as "Not sure yet".');
  }
  if (payment.amountMinor !== transaction.amountMinor || payment.currency !== transaction.currency) {
    throw refuse(422, 'AMOUNT_MISMATCH', `That payment is for ${formatMoney(payment.amountMinor, payment.currency)}. Record a different amount as "Not sure yet".`);
  }
  // Banks show whole minutes, so allow the minute in which the checkout opened.
  if (transaction.receiptAt < payment.createdAt - 60_000) {
    throw refuse(422, 'RECEIVED_TOO_EARLY', 'That money arrived before the payment was created.');
  }
  const reservation = reservations.find((item) => OPEN_STATES.includes(item.state)) ?? reservations[0];
  if (OPEN_STATES.includes(reservation.state)) {
    await adjust(transaction.accountId, reservation.periodKey, { [counterOf(reservation.state)]: -reservation.amountMinor }, session);
  }
  await CheckoutReservation.updateOne(
    { _id: reservation._id },
    { $set: { state: 'matched', bankTransactionId: transaction._id, closedAt: new Date() } },
    { session },
  );
}


/**
 * Every change to a bank's entries also writes the bank itself. So a bank check or month closing at the same
 * moment conflicts instead of missing the entry. A credit inside a checked time proves that check wrong:
 * the bank closes until its own total agrees again. Returns true then.
 */
async function touchAccount({ accountId, direction, receiptAt }, session) {
  const account = await ReceivingAccount.findOneAndUpdate({ _id: accountId }, { $set: { updatedAt: new Date() } }, { session, returnDocument: 'after' });
  if (direction !== 'in' || !account.reconciledThrough || receiptAt > account.reconciledThrough) {
    return false;
  }
  await ReceivingAccount.updateOne({ _id: accountId }, { $set: { needsCheck: true, reconciledThrough: new Date(receiptAt.getTime() - 1) } }, { session });
  return true;
}

/**
 * Unpaid payments that a credit could belong to: same bank, exact amount, created before the money came.
 * Only a list for a person. Equal amounts can come from different customers.
 */
export async function findPaymentsFor(credit) {
  const shown = await CheckoutReservation.find({ accountId: credit.accountId, amountMinor: credit.amountMinor, createdAt: { $lte: new Date(credit.receiptAt.getTime() + 60_000) } }).sort({ _id: -1 }).limit(50).lean();
  const matched = await CheckoutReservation.distinct('paymentId', { paymentId: { $in: shown.map((item) => item.paymentId) }, state: 'matched' });
  const free = shown.map((item) => item.paymentId).filter((id) => !matched.some((other) => other.equals(id)));
  const payments = await Payment.find({ _id: { $in: free }, currency: credit.currency, state: { $nin: PAID_STATES } }).sort({ _id: -1 }).limit(5).select('publicId orderId state').lean();
  const proofs = await ProofAttempt.find({ paymentId: { $in: payments.map((payment) => payment._id) } }).sort({ _id: -1 }).select('paymentId inputReference').lean();
  return payments.map((payment) => ({ ...payment, reference: proofs.find((proof) => proof.paymentId.equals(payment._id))?.inputReference ?? null }));
}

/** Record money that actually moved. Incoming credits always count, even past the cap. */
export async function recordTransaction(provider, input, actor, now = new Date()) {
  const { direction, amountMinor, receiptAt, reference, note, classification, paymentId, confirmedDistinct } = input;
  if (receiptAt > now) {
    throw refuse(422, 'FUTURE_DATE', 'The date and time cannot be in the future.');
  }
  const account = await ensureAccount(provider);
  await ensurePeriod(account._id, now);
  const periodKey = periodKeyOf(receiptAt);
  const referenceKey = referenceKeyOf(reference);
  const counter = direction === 'in' ? 'grossMinor' : 'outgoingMinor';

  try {
    return await withTransaction(async (session) => {
      if (!referenceKey && !confirmedDistinct) {
        const similar = await BankTransaction.exists({ accountId: account._id, direction, amountMinor, receiptAt, voidedAt: null }).session(session);
        if (similar) {
          throw refuse(409, 'POSSIBLE_DUPLICATE', 'The same amount at the same time is already recorded. Add the bank reference, or confirm that this is a different transfer.');
        }
      }
      const [transaction] = await BankTransaction.create(
        [{ accountId: account._id, direction, amountMinor, currency: account.currency, receiptAt, periodKey, bankReference: reference || null, referenceKey, note: note || null, recordedBy: actor.actorId, classification: direction === 'in' ? classification : 'external' }],
        { session },
      );
      // An earlier month may have no record yet when history is entered for the first time.
      await BankUsagePeriod.updateOne(
        { accountId: account._id, periodKey },
        {
          $inc: { [counter]: amountMinor, version: 1 },
          $setOnInsert: { closed: true, pendingMinor: 0, reservedMinor: 0, [counter === 'grossMinor' ? 'outgoingMinor' : 'grossMinor']: 0 },
        },
        { session, upsert: true, setDefaultsOnInsert: false },
      );
      if (direction === 'in' && classification === 'checkout') {
        await matchCredit(transaction, paymentId, session);
      }
      const recheck = await touchAccount(transaction, session);
      await writeAudit(
        { ...actor, action: 'capacity.transaction', entityType: 'bank_transaction', entityId: String(transaction._id), after: { provider, direction, amountMinor, periodKey, classification: transaction.classification, paymentId: classification === 'checkout' ? paymentId : null, ...(recheck ? { recheck } : {}) } },
        session,
      );
      return transaction;
    });
  } catch (error) {
    if (isDuplicateKey(error, 'referenceKey')) {
      throw refuse(409, 'DUPLICATE_REFERENCE', 'That bank reference is already recorded for this bank.');
    }
    throw error;
  }
}

/** Explain a credit that was recorded as "Not sure yet". Gross was already counted and stays the same. */
export async function classifyCredit(provider, transactionId, { classification, paymentId }, actor) {
  const account = await ensureAccount(provider);
  await withTransaction(async (session) => {
    const transaction = await BankTransaction.findOneAndUpdate(
      { _id: transactionId, accountId: account._id, direction: 'in', classification: 'unknown', voidedAt: null },
      { $set: { classification }, $inc: { version: 1 } },
      { session, returnDocument: 'after', runValidators: true },
    );
    if (!transaction) {
      throw refuse(409, 'ALREADY_CLASSIFIED', 'That credit is already explained. Refresh the page.');
    }
    if (classification === 'checkout') {
      await matchCredit(transaction, paymentId, session);
    }
    await writeAudit(
      { ...actor, action: 'capacity.classify', entityType: 'bank_transaction', entityId: String(transactionId), before: { classification: 'unknown' }, after: { classification, paymentId: paymentId || null } },
      session,
    );
  });
}

/** Put a payment's amount back as open when the credit matched to it turns out to be a wrong entry. */
async function unmatchCredit(transaction, now, session) {
  const reservation = await CheckoutReservation.findOne({ bankTransactionId: transaction._id }).session(session);
  if (!reservation) {
    return;
  }
  const payment = await Payment.findById(reservation.paymentId).session(session);
  const otherActive = await CheckoutReservation.exists({ paymentId: payment._id, state: 'active' }).session(session);
  const state = payment.proofAttempts > 0 ? 'pending' : otherActive ? 'held' : 'active';
  const periodKey = periodKeyOf(now);
  await adjust(transaction.accountId, periodKey, { [counterOf(state)]: reservation.amountMinor }, session);
  await CheckoutReservation.updateOne({ _id: reservation._id }, { $set: { state, periodKey, bankTransactionId: null, closedAt: null } }, { session });
}

/**
 * Remove a mistyped entry from the totals. The entry stays visible with the reason.
 * New checkouts close until the bank's own total agrees again, so this cannot be used to make room.
 */
export async function voidTransaction(provider, transactionId, { reason, codeConfirmed }, actor, now = new Date()) {
  const note = String(reason ?? '').trim();
  if (note.length < 10 || note.length > 500) {
    throw refuse(422, 'REASON_REQUIRED', 'Say what was wrong with the entry: 10 to 500 characters.');
  }
  const account = await ensureAccount(provider);
  await ensurePeriod(account._id, now);
  await withTransaction(async (session) => {
    const entry = await BankTransaction.findOneAndUpdate(
      { _id: transactionId, accountId: account._id, voidedAt: null },
      { $set: { voidedAt: now, voidedBy: actor.actorId, voidReason: note, referenceKey: null }, $inc: { version: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!entry) {
      throw refuse(409, 'ALREADY_REMOVED', 'That entry is already removed. Refresh the page.');
    }
    const used =
      (await TransactionAllocation.exists({ bankTransactionId: entry._id }).session(session)) ||
      (await Refund.exists({ bankTransactionId: entry._id }).session(session));
    if (used) {
      throw refuse(409, 'ENTRY_IN_USE', 'A verified payment or a refund stands on this entry, so it cannot be removed.');
    }
    await demandCode(codeConfirmed);
    await adjust(account._id, entry.periodKey, { [entry.direction === 'in' ? 'grossMinor' : 'outgoingMinor']: -entry.amountMinor }, session);
    if (entry.direction === 'in') {
      await unmatchCredit(entry, now, session);
      await ReceivingAccount.updateOne({ _id: account._id }, { $set: { needsCheck: true } }, { session });
    }
    await touchAccount(entry, session);
    await writeAudit(
      { ...actor, action: 'capacity.void', entityType: 'bank_transaction', entityId: String(entry._id), before: { provider, direction: entry.direction, amountMinor: entry.amountMinor, periodKey: entry.periodKey, classification: entry.classification }, reason: note },
      session,
    );
  });
}

async function totalsFor(accountId, periodKey, session) {
  // One at a time: a transaction session does not support parallel reads.
  const [gross] = await BankTransaction.aggregate([
    { $match: { accountId, periodKey, direction: 'in', voidedAt: null } },
    { $group: { _id: null, total: { $sum: '$amountMinor' } } },
  ]).session(session);
  const open = await CheckoutReservation.find({ accountId, periodKey, state: { $in: OPEN_STATES } }).session(session).lean();
  const sum = (counter) => open.filter((item) => counterOf(item.state) === counter).reduce((total, item) => total + item.amountMinor, 0);
  return { grossMinor: gross?.total ?? 0, pendingMinor: sum('pendingMinor'), reservedMinor: sum('reservedMinor') };
}

/** True when a month's counters equal the records they summarize. */
export async function countersMatch(accountId, periodKey, session = null) {
  const period = await BankUsagePeriod.findOne({ accountId, periodKey }).session(session);
  const totals = await totalsFor(accountId, periodKey, session);
  return Object.entries(totals).every(([field, total]) => period?.[field] === total);
}

/**
 * Confirm that every credit up to `coveredThrough` is recorded, by comparing the bank's own
 * month total with ours. Only then can room held by unpaid checkouts be released.
 */
export async function reconcile(provider, { coveredThrough, statementGrossMinor }, actor, now = new Date()) {
  const account = await ensureAccount(provider);
  await ensurePeriod(account._id, now);
  const periodKey = periodKeyOf(coveredThrough);
  if (coveredThrough > now) {
    throw refuse(422, 'FUTURE_DATE', 'The time checked cannot be in the future.');
  }

  // Close sessions whose time has passed, so their payments show the right state below.
  const ended = { accountId: account._id, state: { $in: OPEN_STATES }, expiresAt: { $lte: coveredThrough } };
  for (const paymentId of await CheckoutReservation.distinct('paymentId', ended)) {
    await expireIfDue(await Payment.findById(paymentId));
  }

  return withTransaction(async (session) => {
    const current = await ReceivingAccount.findById(account._id).session(session);
    const previous = current.reconciledThrough;
    if (previous && coveredThrough <= previous) {
      throw refuse(409, 'ALREADY_COVERED', 'A check up to that time or later is already recorded.');
    }
    if (previous && previous < new Date(periodStart(periodKey) - 1)) {
      const month = periodKeyOf(previous);
      throw refuse(422, 'MONTH_NOT_FINISHED', `Finish ${month} first: check it up to 11:59 PM on its last day, then check the next month.`);
    }

    const [recorded] = await BankTransaction.aggregate([
      { $match: { accountId: account._id, periodKey, direction: 'in', voidedAt: null, receiptAt: { $lte: coveredThrough } } },
      { $group: { _id: null, total: { $sum: '$amountMinor' } } },
    ]).session(session);
    const recordedMinor = recorded?.total ?? 0;
    if (recordedMinor !== statementGrossMinor) {
      throw refuse(422, 'TOTAL_MISMATCH', `The bank total is ${formatMoney(statementGrossMinor, 'PHP')} but ${formatMoney(recordedMinor, 'PHP')} is recorded. Find and record what is missing, then check again.`);
    }
    if (!(await countersMatch(account._id, periodKeyOf(now), session))) {
      throw refuse(409, 'COUNTER_MISMATCH', 'The usage counters do not match the records. Checkout stays closed for this bank. Contact the developer.');
    }

    const candidates = await CheckoutReservation.find(ended).session(session).lean();
    const payments = await Payment.find({ _id: { $in: candidates.map((item) => item.paymentId) } }).session(session).lean();
    const unexplained = await BankTransaction.find({ accountId: account._id, direction: 'in', classification: 'unknown', voidedAt: null }).session(session).lean();
    const stateOf = new Map(payments.map((payment) => [String(payment._id), payment.state]));
    const releasable = candidates.filter((item) => {
      const state = stateOf.get(String(item.paymentId));
      // A paid payment stands on its credit at one bank, so its room at any other bank is over.
      const finished = item.state === 'held' || PAID_STATES.includes(state) || (item.state === 'active' ? ['expired', 'cancelled'].includes(state) : state === 'rejected');
      // An unexplained credit of the same amount could be this customer's money.
      const mayBePaid = unexplained.some((credit) => credit.amountMinor === item.amountMinor && credit.receiptAt >= item.createdAt - 60_000);
      return finished && !mayBePaid;
    });

    let releasedMinor = 0;
    for (const item of releasable) {
      await adjust(account._id, item.periodKey, { [counterOf(item.state)]: -item.amountMinor }, session);
      releasedMinor += item.amountMinor;
    }
    const ids = releasable.map((item) => item._id);
    await CheckoutReservation.updateMany({ _id: { $in: ids } }, { $set: { state: 'released', closedAt: now } }, { session });
    // No money arrived, so the customer may safely start a new checkout for the order,
    // unless another bank still holds room for the same payment, or already received its money.
    const paymentIds = releasable.map((item) => item.paymentId);
    const stillOpen = await CheckoutReservation.distinct('paymentId', { paymentId: { $in: paymentIds }, state: { $in: [...OPEN_STATES, 'matched'] } }).session(session);
    await Payment.updateMany({ _id: { $in: paymentIds, $nin: stillOpen }, state: { $in: ['expired', 'rejected'] } }, { $set: { holdsOrder: false } }, { session });

    await ReceivingAccount.updateOne({ _id: account._id }, { $set: { reconciledThrough: coveredThrough, needsCheck: false } }, { session });
    const [record] = await BankReconciliation.create(
      [{ accountId: account._id, periodKey, coveredThrough, statementGrossMinor, releasedCount: ids.length, releasedMinor, actorId: actor.actorId }],
      { session },
    );
    await writeAudit(
      { ...actor, action: 'capacity.reconcile', entityType: 'receiving_account', entityId: provider, before: { reconciledThrough: previous }, after: { reconciledThrough: coveredThrough, statementGrossMinor, releasedCount: ids.length, releasedMinor } },
      session,
    );
    return record;
  });
}

/** Change a bank's limits. The cap can be lowered but never raised above the approved policy. */
export async function updateAccount(provider, { capMinor, bufferMinor, staleHours, paused, reason, version }, actor, now = new Date()) {
  if (!Number.isSafeInteger(capMinor) || capMinor < 0 || capMinor > POLICY_CAP_MINOR) {
    throw refuse(422, 'INVALID_CAP', `The monthly limit can be at most ${formatMoney(POLICY_CAP_MINOR, 'PHP')}.`);
  }
  if (!Number.isSafeInteger(bufferMinor) || bufferMinor < 0 || bufferMinor > capMinor) {
    throw refuse(422, 'INVALID_BUFFER', 'The safety buffer must be between zero and the monthly limit.');
  }
  if (!Number.isInteger(staleHours) || staleHours < 1 || staleHours > MAX_STALE_HOURS) {
    throw refuse(422, 'INVALID_HOURS', `Hours between checks must be from 1 to ${MAX_STALE_HOURS}.`);
  }
  const account = await ensureAccount(provider);
  await ensurePeriod(account._id, now);
  await withTransaction(async (session) => {
    const before = await ReceivingAccount.findOneAndUpdate(
      { _id: account._id, version },
      { $set: { capMinor, bufferMinor, staleHours, paused }, $inc: { version: 1 } },
      { session },
    );
    if (!before) {
      throw refuse(409, 'VERSION_CONFLICT', 'Someone else changed these settings. Reload the page and try again.');
    }
    // Touch the counter record so a reservation using the old limits conflicts and retries.
    await adjust(account._id, periodKeyOf(now), {}, session);
    await writeAudit(
      {
        ...actor,
        action: 'capacity.settings',
        entityType: 'receiving_account',
        entityId: provider,
        before: { capMinor: before.capMinor, bufferMinor: before.bufferMinor, staleHours: before.staleHours, paused: before.paused },
        after: { capMinor, bufferMinor, staleHours, paused },
        reason,
      },
      session,
    );
  });
}

const LEVELS = [
  [100, 'error', 'Limit reached'],
  [95, 'error', 'Almost full'],
  [90, 'error', 'Very high use'],
  [80, 'pending', 'High use'],
  [75, 'pending', 'Getting full'],
];

/** One status line per bank for the dashboard, most serious reason first. */
export function describeCapacity({ account, available, fresh, usedPercent }) {
  if (account.paused) {
    return { tone: 'unavailable', icon: 'ban', label: 'Paused' };
  }
  if (!fresh) {
    return { tone: 'error', icon: 'triangle-alert', label: account.reconciledThrough ? 'Closed: bank check overdue' : 'Closed: never checked' };
  }
  if (available === 0) {
    return { tone: 'error', icon: 'ban', label: 'Closed: limit reached' };
  }
  const level = LEVELS.find(([percent]) => usedPercent >= percent);
  return level ? { tone: level[1], icon: 'triangle-alert', label: level[2] } : { tone: 'success', icon: 'check', label: 'Open' };
}
