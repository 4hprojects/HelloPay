import { config } from '../../config/index.js';
import { sha256 } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError } from '../../lib/errors.js';
import { writeAudit } from '../audit/audit.js';
import { ensureAccount, ensurePeriod, reserve } from '../capacity/capacity.service.js';
import { Payment } from '../payments/payment.model.js';
import { expireIfDue } from '../payments/payment.service.js';
import { Project } from '../projects/project.model.js';
import { listMethods } from '../providers/providers.js';

/** Resolve a checkout link. Unknown and malformed links look the same. */
export async function findCheckout(token) {
  const payment = /^[A-Za-z0-9_-]{43}$/.test(token)
    ? await Payment.findOne({ tokenHash: sha256(token), environment: config.environment })
    : null;
  if (!payment) {
    throw new AppError(404, 'CHECKOUT_NOT_FOUND', 'This checkout link is not valid. Go back to the site you are buying from and open the payment again.');
  }
  return {
    payment: await expireIfDue(payment),
    project: await Project.findById(payment.projectId).lean(),
  };
}

/** Record the chosen method and start the time limit the first time a QR is revealed. */
export async function selectMethod(payment, methodId) {
  if (payment.state !== 'awaiting_payment') {
    throw new AppError(409, 'NOT_AWAITING_PAYMENT', 'A payment method can no longer be chosen for this payment.');
  }
  const methods = await listMethods(payment);
  const method = methods.find((item) => String(item._id) === String(methodId));
  if (!method) {
    throw new AppError(422, 'METHOD_REQUIRED', 'Choose a payment method.');
  }
  if (!method.available) {
    throw new AppError(409, 'METHOD_UNAVAILABLE', 'That method is not available right now. Choose another one.');
  }
  const account = method.kind === 'manual_qr' ? await ensureAccount(method.provider) : null;
  if (account) {
    await ensurePeriod(account._id, new Date());
  }
  return withTransaction(async (session) => {
    const now = new Date();
    const firstReveal = payment.qrShownAt
      ? {}
      : { qrShownAt: now, expiresAt: new Date(now.getTime() + config.reservationMinutes * 60_000) };
    const updated = await Payment.findOneAndUpdate(
      { _id: payment._id, state: 'awaiting_payment', version: payment.version, qrShownAt: payment.qrShownAt },
      { $set: { methodId: method._id, ...firstReveal } },
      { session, returnDocument: 'after' },
    );
    if (!updated) {
      throw new AppError(409, 'VERSION_CONFLICT', 'This payment just changed. Refresh and try again.');
    }
    if (account) {
      await reserve({ payment: updated, account, expiresAt: updated.expiresAt, now }, session);
    }
    await writeAudit(
      { actorType: 'customer', action: 'checkout.method_selected', entityType: 'payment', entityId: payment.publicId, projectId: payment.projectId, after: { provider: method.provider, methodVersion: method.version } },
      session,
    );
    return updated;
  });
}
