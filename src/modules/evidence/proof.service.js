import { randomBytes } from 'node:crypto';
import { config } from '../../config/index.js';
import { sha256 } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey } from '../../lib/errors.js';
import { ensureAccount, ensurePeriod, markPending } from '../capacity/capacity.service.js';
import { enqueueReading } from '../ocr/ocr.service.js';
import { Payment } from '../payments/payment.model.js';
import { transition } from '../payments/payment.service.js';
import { PROOF_STATES } from '../payments/states.js';
import { PaymentMethod } from '../providers/method.model.js';
import { ADAPTERS } from '../providers/providers.js';
import { inspectImage } from './image.js';
import { ProofAttempt } from './proof.model.js';
import { evidenceStorage } from './storage.js';

const CUSTOMER = { actorType: 'customer', actorId: null };
const CLOSED_STATES = ['expired', 'cancelled'];

/** Proof is possible only after a payment method was shown, and only a few times. */
export const canSubmitProof = (payment) =>
  PROOF_STATES.includes(payment.state) &&
  Boolean(payment.qrShownAt) &&
  payment.proofAttempts < config.maxProofAttempts;

/**
 * Store a proof and send the payment to review. A screenshot is a claim, not evidence
 * of received funds, so this can never verify a payment.
 */
export async function submitProof(payment, { buffer, reference }) {
  const inputReference = String(reference ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._/-]{3,63}$/.test(inputReference)) {
    throw new AppError(422, 'REFERENCE_INVALID', 'Enter the transaction reference from your receipt: 4 to 64 letters or digits.');
  }
  if (!buffer?.length) {
    throw new AppError(422, 'IMAGE_REQUIRED', 'Choose a screenshot of your receipt.');
  }

  const digest = sha256(buffer);
  const earlier = await ProofAttempt.findOne({ paymentId: payment._id, sha256: digest });
  if (earlier) {
    if (payment.state === 'correction_required') {
      throw new AppError(409, 'SAME_IMAGE', 'You already sent this image. Upload a corrected one.');
    }
    return { payment, attempt: earlier }; // a repeated submit of the same proof is not an error
  }
  if (!canSubmitProof(payment)) {
    throw new AppError(409, 'PROOF_NOT_ACCEPTED', 'This payment is not waiting for a proof.');
  }

  const image = await inspectImage(buffer);
  const { provider } = await PaymentMethod.findById(payment.methodId);
  const account = ADAPTERS[provider].kind === 'manual_qr' ? await ensureAccount(provider) : null;
  if (account) {
    await ensurePeriod(account._id, new Date());
  }
  const late = CLOSED_STATES.includes(payment.state);
  const name = randomBytes(24).toString('hex');
  const objectKey = `${name.slice(0, 2)}/${name}`;
  await evidenceStorage.put(objectKey, buffer);

  try {
    return await withTransaction(async (session) => {
      const replacement = await Payment.exists({
        _id: { $ne: payment._id },
        projectId: payment.projectId,
        orderId: payment.orderId,
        holdsOrder: true,
      }).session(session);
      const updated = await transition(
        payment,
        late ? 'review_required' : 'proof_submitted',
        {
          actor: CUSTOMER,
          reason: late ? 'Proof sent after the session closed' : 'Proof sent',
          set: { proofAttempts: payment.proofAttempts + 1, holdsOrder: !replacement, customerMessage: null },
        },
        session,
      );
      const [attempt] = await ProofAttempt.create(
        [
          {
            paymentId: payment._id,
            projectId: payment.projectId,
            methodId: payment.methodId,
            attempt: updated.proofAttempts,
            objectKey,
            sha256: digest,
            bytes: buffer.length,
            ...image,
            inputReference,
            late,
          },
        ],
        { session },
      );
      await enqueueReading(attempt, session);
      if (account) {
        await markPending({ payment: updated, account, now: new Date() }, session);
      }
      return { payment: updated, attempt };
    });
  } catch (error) {
    await evidenceStorage.remove(objectKey);
    // A parallel submit of the same image won; report its result.
    if (error.code === 'VERSION_CONFLICT' || isDuplicateKey(error)) {
      const winner = await ProofAttempt.findOne({ paymentId: payment._id, sha256: digest });
      if (winner) {
        return { payment: await Payment.findById(payment._id), attempt: winner };
      }
    }
    throw error;
  }
}
