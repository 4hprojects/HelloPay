import { randomInt, randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { decrypt, encrypt, randomToken, sha256 } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey, notFound } from '../../lib/errors.js';
import { enqueueEmail } from '../email/email.outbox.js';
import { enqueueEvent } from '../webhooks/outbox.js';
import { CheckoutReservation } from '../capacity/capacity.model.js';
import { PaymentMethod } from '../providers/method.model.js';
import { TransactionAllocation } from './allocation.model.js';
import { Payment, PaymentEvent } from './payment.model.js';
import { canTransition } from './states.js';

const ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O or 1/I: customers may type it
const TOKEN_PURPOSE = 'payment.checkout_token';
const SYSTEM = { actorType: 'system', actorId: null };

const newPublicId = () =>
  `HP-${Array.from({ length: 10 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join('')}`;

export const checkoutUrl = (payment) =>
  `${config.baseUrl}/checkout/${decrypt(payment.tokenSealed, TOKEN_PURPOSE)}`;

/** Append the event, and queue the project update and the customer's email. `announce: false` is for changes that return to an announced state. */
async function recordEvent(payment, fromState, actor, reason, session, announce = true) {
  const [event] = await PaymentEvent.create(
    [
      {
        eventId: randomUUID(),
        paymentId: payment._id,
        projectId: payment.projectId,
        sequence: payment.version,
        fromState,
        toState: payment.state,
        actorType: actor.actorType,
        actorId: actor.actorId,
        reason: reason ?? null,
      },
    ],
    { session },
  );
  if (announce) {
    await enqueueEvent(payment, event, session);
    await enqueueEmail(payment, event, checkoutUrl(payment), session);
  }
}

/** Create a payment, or return the one an identical earlier request created. */
export async function createPayment({ project, input, requestHash, idempotencyKey, actor }) {
  const replay = async () => {
    const existing = await Payment.findOne({ projectId: project._id, idempotencyKey });
    if (existing && existing.requestHash !== requestHash) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used with a different request.');
    }
    return existing;
  };

  const earlier = await replay();
  if (earlier) {
    return { payment: await expireIfDue(earlier), created: false };
  }
  if (!project.enabled) {
    throw new AppError(403, 'PROJECT_DISABLED', 'New checkouts are paused for this project.');
  }

  // Without any method in this currency nobody could ever pay. A method that is only turned off can come back.
  if (!(await PaymentMethod.exists({ environment: config.environment, projectIds: project._id, currency: input.currency }))) {
    throw new AppError(422, 'CURRENCY_NOT_AVAILABLE', `This project has no payment method for ${input.currency}.`);
  }

  const token = randomToken(32);
  try {
    const payment = await withTransaction(async (session) => {
      const [created] = await Payment.create(
        [
          {
            ...input,
            publicId: newPublicId(),
            projectId: project._id,
            idempotencyKey,
            requestHash,
            tokenHash: sha256(token),
            tokenSealed: encrypt(token, TOKEN_PURPOSE),
            state: 'awaiting_payment',
            version: 1,
            holdsOrder: true,
            expiresAt: new Date(Date.now() + config.sessionMinutes * 60_000),
          },
        ],
        { session },
      );
      await recordEvent(created, null, actor, null, session);
      return created;
    });
    return { payment, created: true };
  } catch (error) {
    if (!isDuplicateKey(error)) {
      throw error;
    }
    // A parallel request won. Same key: return its payment. Same order: refuse a second checkout.
    const winner = await replay();
    if (winner) {
      return { payment: winner, created: false };
    }
    const active = await Payment.findOne({ projectId: project._id, orderId: input.orderId, holdsOrder: true });
    if (!active) {
      throw error;
    }
    const current = await expireIfDue(active);
    if (!current.holdsOrder) {
      return createPayment({ project, input, requestHash, idempotencyKey, actor });
    }
    throw new AppError(409, 'ORDER_HAS_ACTIVE_PAYMENT', 'This order already has a payment that is open, under review or paid.', {
      paymentId: current.publicId,
      status: current.state,
    });
  }
}

/**
 * Move a payment to another state and append the matching event.
 * The version check makes parallel changes fail instead of overwriting each other.
 */
export async function transition(payment, toState, { actor, reason, set = {}, announce = true }, session) {
  if (!canTransition(payment.state, toState)) {
    throw new AppError(409, 'INVALID_STATE', 'This payment can no longer be changed that way.');
  }
  // Whoever calls this, a payment is never verified without an allocated bank credit.
  if (toState === 'verified' && !(await TransactionAllocation.exists({ paymentId: payment._id }).session(session ?? null))) {
    throw new AppError(409, 'NO_ALLOCATION', 'A payment cannot be verified without an actual bank credit.');
  }
  const updated = await Payment.findOneAndUpdate(
    { _id: payment._id, version: payment.version, state: payment.state },
    { $set: { ...set, state: toState }, $inc: { version: 1 } },
    { session, returnDocument: 'after', runValidators: true },
  );
  if (!updated) {
    throw new AppError(409, 'VERSION_CONFLICT', 'This payment just changed. Refresh and try again.');
  }
  await recordEvent(updated, payment.state, actor, reason, session, announce);
  return updated;
}

/** Close a session whose time has passed. Returns the current payment. */
export async function expireIfDue(payment) {
  if (payment.state !== 'awaiting_payment' || payment.expiresAt > new Date()) {
    return payment;
  }
  try {
    return await withTransaction((session) =>
      transition(
        payment,
        'expired',
        {
          actor: SYSTEM,
          reason: 'Session time ended',
          // After a QR was shown the customer may already have paid, so keep blocking a second checkout.
          set: { holdsOrder: Boolean(payment.qrShownAt) },
        },
        session,
      ),
    );
  } catch (error) {
    if (error.code !== 'VERSION_CONFLICT') {
      throw error;
    }
    return Payment.findById(payment._id);
  }
}

/** Close every session whose time has passed, so projects hear about it without asking. */
export async function expireOverdue(now = new Date()) {
  const due = await Payment.find({ environment: config.environment, state: 'awaiting_payment', expiresAt: { $lte: now } }).sort({ expiresAt: 1 }).limit(200);
  for (const payment of due) {
    await expireIfDue(payment);
  }
  return due.length;
}

/** Load one of the project's payments. Another tenant's payment looks the same as a missing one. */
export async function findProjectPayment(project, publicId) {
  const payment = await Payment.findOne({ projectId: project._id, publicId: String(publicId) });
  if (!payment) {
    throw notFound('That payment does not exist.');
  }
  return expireIfDue(payment);
}

/**
 * Give up an unpaid session and free its order. Bank room stays counted until the next bank check,
 * and late proof is still accepted, because the customer may have paid after all.
 */
async function giveUp(payment, from, actor, reason) {
  if (payment.state === 'cancelled') {
    return payment;
  }
  if (!from.includes(payment.state)) {
    throw new AppError(409, 'NOT_CANCELLABLE', 'Only an unpaid payment without proof can be cancelled.', { status: payment.state });
  }
  return withTransaction(async (session) => {
    if (await CheckoutReservation.exists({ paymentId: payment._id, state: 'matched' }).session(session)) {
      throw new AppError(409, 'NOT_CANCELLABLE', 'A transfer for this payment is already being checked, so it cannot be cancelled.', { status: payment.state });
    }
    return transition(payment, 'cancelled', { actor, reason, set: { holdsOrder: false } }, session);
  });
}

/** The project gives up an unpaid session. */
export async function cancelPayment(project, publicId, actor) {
  return giveUp(await findProjectPayment(project, publicId), ['awaiting_payment', 'expired'], actor, 'Cancelled by project');
}

/** The customer says that they did not pay before the time ended, and wants a new checkout. */
export const restartPayment = (payment) =>
  giveUp(payment, ['expired'], { actorType: 'customer', actorId: null }, 'Customer did not pay and starts again');
