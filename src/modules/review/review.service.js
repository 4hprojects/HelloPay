import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey } from '../../lib/errors.js';
import { formatMoney } from '../../lib/present.js';
import { writeAudit } from '../audit/audit.js';
import { BankTransaction, CheckoutReservation } from '../capacity/capacity.model.js';
import { matchCredit } from '../capacity/capacity.service.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { OcrResult } from '../ocr/ocr.model.js';
import { linesOf } from '../ocr/ocr.service.js';
import { TransactionAllocation } from '../payments/allocation.model.js';
import { Payment } from '../payments/payment.model.js';
import { transition } from '../payments/payment.service.js';
import { highestSeverity } from '../validation/rules.js';
import { checkProof } from '../validation/validation.service.js';
import { Refund } from './refund.model.js';

export const REVIEW_STATES = Object.freeze(['pending_manual_verification', 'review_required']);
export const REOPEN_STATES = Object.freeze(['expired', 'cancelled', 'rejected', 'correction_required']);
export const REFUND_STATES = Object.freeze(['verified', 'partially_refunded']);
export const REVERSAL_STATES = Object.freeze(['verified', 'partially_refunded', 'disputed']);
const MIN_REASON = 10;

const refuse = (status, code, message) => new AppError(status, code, message);

/** Load the payment the reviewer was looking at. A changed payment must be looked at again. */
async function loadCurrent(paymentId, version, states, session) {
  const payment = await Payment.findOne({ _id: paymentId, environment: config.environment }).session(session);
  if (!payment || payment.version !== version) {
    throw refuse(409, 'VERSION_CONFLICT', 'This payment just changed. Look at it again before you decide.');
  }
  if (!states.includes(payment.state)) {
    throw refuse(409, 'INVALID_STATE', 'This payment can no longer be changed that way.');
  }
  return payment;
}

function requireReason(reason, purpose) {
  const text = String(reason ?? '').trim();
  if (text.length < MIN_REASON || text.length > 500) {
    throw refuse(422, 'REASON_REQUIRED', `${purpose}: 10 to 500 characters.`);
  }
  return text;
}
const requireCode = (confirmed) => {
  if (!confirmed) {
    throw refuse(422, 'CODE_REQUIRED', 'Enter a new code from your authenticator app.');
  }
};

const finding = (rule, severity, code, message) => ({ rule, severity, code, message });

/** Everything known against approving this payment, from the records as they are now. */
export async function assessPayment(payment, session = null) {
  const proof = await ProofAttempt.findOne({ paymentId: payment._id }).sort({ attempt: -1 }).session(session);
  const findings = [];
  if (proof) {
    const result = await OcrResult.findOne({ proofId: proof._id }).sort({ _id: -1 }).session(session);
    findings.push(...(await checkProof({ payment, proof, lines: linesOf(result) }, session)).findings);
  } else {
    findings.push(finding('REVIEW', 'high', 'NO_PROOF', 'The customer sent no proof.'));
  }
  const other = await Payment.findOne({ _id: { $ne: payment._id }, projectId: payment.projectId, orderId: payment.orderId, holdsOrder: true }).session(session);
  if (other) {
    findings.push(finding('REVIEW', 'high', 'ORDER_HAS_OTHER_PAYMENT', `The same order also has payment ${other.publicId}. The customer may have paid twice.`));
  }
  return { findings, risk: highestSeverity(findings), otherPayment: other };
}

export const needsExtraConfirmation = (risk) => ['high', 'critical'].includes(risk);

/** The credit already matched to a payment, or recorded credits a reviewer may choose from. */
export async function findCreditsFor(payment) {
  const reservations = await CheckoutReservation.find({ paymentId: payment._id }).lean();
  const matched = reservations.find((item) => item.bankTransactionId);
  if (matched) {
    return { matched: await BankTransaction.findById(matched.bankTransactionId).lean(), candidates: [] };
  }
  const candidates = await BankTransaction.find({
    accountId: { $in: reservations.map((item) => item.accountId) },
    direction: 'in',
    classification: 'unknown',
    voidedAt: null,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    receiptAt: { $gte: new Date(payment.createdAt.getTime() - 60_000) },
  }).sort({ receiptAt: -1 }).limit(20).lean();
  return { matched: null, candidates };
}

/**
 * Verify a payment. It needs one actual bank credit of the exact amount that no other payment uses.
 * The credit, the allocation, the new state and the audit entry commit together or not at all.
 */
export async function approvePayment({ paymentId, version, creditId, reason, codeConfirmed }, actor) {
  try {
    return await withTransaction(async (session) => {
      const payment = await loadCurrent(paymentId, version, REVIEW_STATES, session);
      const { risk, findings, otherPayment } = await assessPayment(payment, session);
      if (risk === 'critical') {
        throw refuse(409, 'CREDIT_ALREADY_USED', findings.find((item) => item.severity === 'critical').message);
      }
      let note = String(reason ?? '').trim().slice(0, 500) || null;
      if (needsExtraConfirmation(risk)) {
        note = requireReason(reason, 'The checks found differences. Say why you still approve');
        requireCode(codeConfirmed);
      }
      const reservations = await CheckoutReservation.find({ paymentId: payment._id }).session(session).lean();
      const matched = reservations.find((item) => item.bankTransactionId);
      if (!creditId || (matched && !matched.bankTransactionId.equals(creditId))) {
        throw refuse(422, 'CREDIT_REQUIRED', 'Choose the bank credit that shows this money arrived.');
      }
      // Writing the credit makes a parallel approval or removal of the same entry conflict and retry.
      const credit = await BankTransaction.findOneAndUpdate(
        { _id: creditId, direction: 'in', voidedAt: null, classification: matched ? 'checkout' : 'unknown' },
        { $set: { classification: 'checkout' }, $inc: { version: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!credit) {
        throw refuse(409, 'CREDIT_UNAVAILABLE', 'That bank credit is no longer free. Refresh and choose again.');
      }
      if (!matched) {
        await matchCredit(credit, payment.publicId, session);
      }
      if (credit.amountMinor !== payment.amountMinor || credit.currency !== payment.currency) {
        throw refuse(422, 'AMOUNT_MISMATCH', 'The bank credit does not have the exact amount.');
      }
      await TransactionAllocation.create(
        [{ paymentId: payment._id, bankTransactionId: credit._id, allocatedMinor: credit.amountMinor, currency: credit.currency, approvedBy: actor.actorId }],
        { session },
      );
      const updated = await transition(payment, 'verified', { actor, reason: note, set: { verifiedAt: new Date(), holdsOrder: !otherPayment, customerMessage: null } }, session);
      await writeAudit(
        {
          ...actor,
          action: 'payment.approve',
          entityType: 'payment',
          entityId: payment.publicId,
          projectId: payment.projectId,
          before: { state: payment.state },
          after: { state: updated.state, bankTransactionId: String(credit._id), risk, findings: findings.map((item) => item.code), sameperson: credit.recordedBy === actor.actorId },
          reason: note,
        },
        session,
      );
      return updated;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw refuse(409, 'CREDIT_UNAVAILABLE', 'That bank credit or payment is already used. Refresh the page.');
    }
    throw error;
  }
}

async function decide({ paymentId, version, from, to, reason, set = {}, action, guard }, actor) {
  return withTransaction(async (session) => {
    const payment = await loadCurrent(paymentId, version, from, session);
    await guard?.(payment, session);
    const updated = await transition(payment, to, { actor, reason, set }, session);
    await writeAudit(
      { ...actor, action, entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, before: { state: payment.state }, after: { state: updated.state }, reason },
      session,
    );
    return updated;
  });
}

/** Ask the customer for a better proof. They see `reason`. */
export async function requestCorrection({ paymentId, version, reason }, actor) {
  const message = requireReason(reason, 'Tell the customer what to send');
  return decide(
    {
      paymentId, version, from: REVIEW_STATES, to: 'correction_required', action: 'payment.correction', reason: message, set: { customerMessage: message },
      guard: (payment) => {
        if (payment.proofAttempts >= config.maxProofAttempts) {
          throw refuse(409, 'NO_ATTEMPTS_LEFT', 'The customer has used every upload. Approve or reject this payment instead.');
        }
      },
    },
    actor,
  );
}

/** Refuse a proof. Never while actual money is matched: that money needs an approval or a return. */
export async function rejectPayment({ paymentId, version, reason }, actor) {
  const message = requireReason(reason, 'Tell the customer why');
  return decide(
    {
      paymentId, version, from: REVIEW_STATES, to: 'rejected', action: 'payment.reject', reason: message, set: { customerMessage: message },
      guard: async (payment, session) => {
        if (await CheckoutReservation.exists({ paymentId: payment._id, state: 'matched' }).session(session)) {
          throw refuse(409, 'MONEY_RECEIVED', 'Bank money is matched to this payment, so it cannot be rejected. Approve it, then refund it if needed.');
        }
      },
    },
    actor,
  );
}

/** Bring a closed payment back to review, for example when its money arrives late. */
export async function reopenPayment({ paymentId, version, reason }, actor) {
  const note = requireReason(reason, 'Say why you open it again');
  return decide({ paymentId, version, from: REOPEN_STATES, to: 'review_required', action: 'payment.reopen', reason: note, set: { customerMessage: null } }, actor);
}

const sentTotal = async (paymentId, session) =>
  (await Refund.find({ paymentId, state: 'sent' }).session(session).lean()).reduce((total, refund) => total + refund.amountMinor, 0);

/** Plan a refund. Nothing is sent: a person makes the transfer in the bank app. */
export async function requestRefund({ paymentId, version, amountMinor, destination, reason, codeConfirmed }, actor) {
  const note = requireReason(reason, 'Say why you refund');
  const target = String(destination ?? '').trim();
  if (target.length < 3 || target.length > 80 || /\d(?:[\s-]?\d){4,}/.test(target)) {
    throw refuse(422, 'DESTINATION_INVALID', 'Enter the bank and the last 4 digits of the account that paid, not the full number.');
  }
  requireCode(codeConfirmed);
  try {
    return await withTransaction(async (session) => {
      const payment = await loadCurrent(paymentId, version, REFUND_STATES, session);
      const allocation = await TransactionAllocation.findOne({ paymentId: payment._id }).session(session);
      const left = allocation.allocatedMinor - (await sentTotal(payment._id, session));
      if (!Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > left) {
        throw refuse(422, 'REFUND_TOO_LARGE', `You can refund at most ${formatMoney(left, payment.currency)}.`);
      }
      const [refund] = await Refund.create(
        [{ paymentId: payment._id, projectId: payment.projectId, amountMinor, currency: payment.currency, reason: note, destination: target, requestedBy: actor.actorId }],
        { session },
      );
      await transition(payment, 'refund_pending', { actor, reason: note }, session);
      await writeAudit(
        { ...actor, action: 'refund.request', entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, after: { refundId: String(refund._id), amountMinor, currency: payment.currency }, reason: note },
        session,
      );
      return refund;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw refuse(409, 'REFUND_OPEN', 'This payment already has an open refund.');
    }
    throw error;
  }
}

async function closeRefund({ paymentId, version, refundId }, state, extra, session, actor) {
  const payment = await loadCurrent(paymentId, version, ['refund_pending'], session);
  const refund = await Refund.findOneAndUpdate(
    { _id: refundId, paymentId: payment._id, state: 'requested' },
    { $set: { state, closedBy: actor.actorId, closedAt: new Date(), ...extra } },
    { session, returnDocument: 'after' },
  );
  if (!refund) {
    throw refuse(409, 'REFUND_CLOSED', 'That refund is already closed. Refresh the page.');
  }
  return { payment, refund };
}

/** Money-out entries that could be this refund: exact amount, recorded, sent after the request, unused. */
export async function findTransfersFor(refund) {
  const transfers = await BankTransaction.find({
    direction: 'out', voidedAt: null, amountMinor: refund.amountMinor, currency: refund.currency, receiptAt: { $gte: new Date(refund.createdAt.getTime() - 60_000) },
  }).sort({ receiptAt: -1 }).limit(20).lean();
  const used = await Refund.distinct('bankTransactionId', { bankTransactionId: { $in: transfers.map((item) => item._id) } });
  return transfers.filter((item) => !used.some((id) => id.equals(item._id)));
}

/** Confirm a refund against the actual outgoing transfer. Monthly gross stays as it was. */
export async function confirmRefund({ paymentId, version, refundId, transferId }, actor) {
  if (!transferId) {
    throw refuse(422, 'TRANSFER_REQUIRED', 'Choose the recorded money-out entry for this refund.');
  }
  try {
    return await withTransaction(async (session) => {
      const { payment, refund } = await closeRefund({ paymentId, version, refundId }, 'sent', { bankTransactionId: transferId }, session, actor);
      const transfer = await BankTransaction.findOneAndUpdate(
        { _id: transferId, direction: 'out', voidedAt: null, amountMinor: refund.amountMinor, currency: refund.currency, receiptAt: { $gte: new Date(refund.createdAt.getTime() - 60_000) } },
        { $inc: { version: 1 } },
        { session },
      );
      if (!transfer) {
        throw refuse(422, 'TRANSFER_MISMATCH', 'That entry is not a money-out transfer of this exact amount after the request.');
      }
      const allocation = await TransactionAllocation.findOne({ paymentId: payment._id }).session(session);
      const full = (await sentTotal(payment._id, session)) === allocation.allocatedMinor;
      const updated = await transition(
        payment,
        full ? 'refunded' : 'partially_refunded',
        { actor, reason: 'Refund sent', set: full ? { holdsOrder: false } : {} }, // a fully refunded order may be paid again
        session,
      );
      await writeAudit(
        { ...actor, action: 'refund.sent', entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, after: { refundId: String(refund._id), bankTransactionId: String(transferId), amountMinor: refund.amountMinor, state: updated.state } },
        session,
      );
      return updated;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw refuse(409, 'TRANSFER_USED', 'That money-out entry already belongs to another refund.');
    }
    throw error;
  }
}

/** Give up a refund that was not sent. */
export async function cancelRefund({ paymentId, version, refundId, reason }, actor) {
  const note = requireReason(reason, 'Say why you cancel the refund');
  return withTransaction(async (session) => {
    const { payment, refund } = await closeRefund({ paymentId, version, refundId }, 'cancelled', {}, session, actor);
    const updated = await transition(payment, await settledState(payment, session), { actor, reason: note, announce: false }, session);
    await writeAudit(
      { ...actor, action: 'refund.cancel', entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, after: { refundId: String(refund._id), state: updated.state }, reason: note },
      session,
    );
    return updated;
  });
}

const settledState = async (payment, session) => ((await sentTotal(payment._id, session)) > 0 ? 'partially_refunded' : 'verified');

/** Mark that a customer or bank contests a verified payment. Refunds stop until it is settled. */
export async function openDispute({ paymentId, version, reason, codeConfirmed }, actor) {
  const note = requireReason(reason, 'Say who disputes the payment and why');
  requireCode(codeConfirmed);
  return decide({ paymentId, version, from: REFUND_STATES, to: 'disputed', action: 'dispute.open', reason: note }, actor);
}

/** The dispute ended and the money stayed. */
export async function closeDispute({ paymentId, version, reason, codeConfirmed }, actor) {
  const note = requireReason(reason, 'Say how the dispute ended');
  requireCode(codeConfirmed);
  return withTransaction(async (session) => {
    const payment = await loadCurrent(paymentId, version, ['disputed'], session);
    // Projects and customers already heard "verified" once, so this is not announced again.
    const updated = await transition(payment, await settledState(payment, session), { actor, reason: note, announce: false }, session);
    await writeAudit(
      { ...actor, action: 'dispute.close', entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, before: { state: payment.state }, after: { state: updated.state }, reason: note },
      session,
    );
    return updated;
  });
}

const reversalFilter = (payment, credit, leftMinor) => ({
  direction: 'out', voidedAt: null, accountId: credit.accountId, amountMinor: leftMinor, currency: payment.currency, receiptAt: { $gte: credit.receiptAt },
});

/** Money-out entries that could be the reversal: same bank, everything that was left, after the credit, unused. */
export async function findReversalsFor(payment, credit, leftMinor) {
  const entries = await BankTransaction.find(reversalFilter(payment, credit, leftMinor)).sort({ receiptAt: -1 }).limit(20).lean();
  const used = await Refund.distinct('bankTransactionId', { bankTransactionId: { $in: entries.map((item) => item._id) } });
  return entries.filter((item) => !used.some((id) => id.equals(item._id)));
}

/** Record that the bank took the money back. It needs the actual money-out entry. Monthly gross stays as it was. */
export async function reversePayment({ paymentId, version, transferId, reason, codeConfirmed }, actor) {
  const note = requireReason(reason, 'Say why the payment was reversed');
  requireCode(codeConfirmed);
  if (!transferId) {
    throw refuse(422, 'TRANSFER_REQUIRED', 'Choose the recorded money-out entry that took this money back.');
  }
  try {
    return await withTransaction(async (session) => {
      const payment = await loadCurrent(paymentId, version, REVERSAL_STATES, session);
      const allocation = await TransactionAllocation.findOne({ paymentId: payment._id }).session(session);
      const credit = await BankTransaction.findById(allocation.bankTransactionId).session(session);
      const left = allocation.allocatedMinor - (await sentTotal(payment._id, session));
      const entry = await BankTransaction.findOneAndUpdate({ ...reversalFilter(payment, credit, left), _id: transferId }, { $inc: { version: 1 } }, { session });
      if (!entry) {
        throw refuse(422, 'TRANSFER_MISMATCH', `That entry is not ${formatMoney(left, payment.currency)} leaving the same bank after this payment arrived.`);
      }
      const [reversal] = await Refund.create(
        [{
          kind: 'reversal', paymentId: payment._id, projectId: payment.projectId, amountMinor: left, currency: payment.currency, reason: note,
          destination: 'Taken back by the bank', requestedBy: actor.actorId, state: 'sent', bankTransactionId: entry._id, closedBy: actor.actorId, closedAt: new Date(),
        }],
        { session },
      );
      const updated = await transition(payment, 'reversed', { actor, reason: note, set: { holdsOrder: false } }, session);
      await writeAudit(
        { ...actor, action: 'payment.reverse', entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, before: { state: payment.state }, after: { state: updated.state, refundId: String(reversal._id), bankTransactionId: String(entry._id), amountMinor: left }, reason: note },
        session,
      );
      return updated;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw refuse(409, 'TRANSFER_USED', 'That money-out entry already belongs to another refund or reversal.');
    }
    throw error;
  }
}
