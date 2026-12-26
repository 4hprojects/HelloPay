// Turns payment state changes into events for the project. See docs/WEBHOOKS.md.
import { Project } from '../projects/project.model.js';
import { returnedMinor } from '../review/refund.model.js';
import { WebhookDelivery } from './webhook.model.js';

export const SCHEMA_VERSION = 1;

/** States without an entry are internal steps. Projects see them as a gap in stateVersion. */
export const EVENT_TYPES = Object.freeze({
  awaiting_payment: 'payment.created',
  proof_submitted: 'payment.submitted',
  review_required: 'payment.review_required',
  correction_required: 'payment.correction_required',
  verified: 'payment.verified',
  rejected: 'payment.rejected',
  expired: 'payment.expired',
  partially_refunded: 'payment.refunded',
  refunded: 'payment.refunded',
  reversed: 'payment.reversed',
});

/** Queue the event for a payment change. Pass the session that stores the change, so neither exists alone. */
export async function enqueueEvent(payment, event, session) {
  const type = EVENT_TYPES[payment.state];
  if (!type) {
    return;
  }
  const project = await Project.findById(payment.projectId, { slug: 1, webhook: 1 }).session(session ?? null);
  if (!project?.webhook) {
    return; // this project asks for the status instead
  }
  const body = JSON.stringify({
    eventId: event.eventId,
    type,
    schemaVersion: SCHEMA_VERSION,
    projectId: project.slug,
    paymentId: payment.publicId,
    orderId: payment.orderId,
    state: payment.state,
    stateVersion: payment.version,
    amountMinor: payment.amountMinor,
    refundedMinor: await returnedMinor(payment._id, session),
    currency: payment.currency,
    occurredAt: event.createdAt.toISOString(),
  });
  await WebhookDelivery.create(
    [{ eventId: event.eventId, type, projectId: payment.projectId, paymentId: payment._id, publicId: payment.publicId, body }],
    { session },
  );
}
