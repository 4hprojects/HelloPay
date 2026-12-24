import { createHmac, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { decrypt, encrypt, randomToken } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { parseDestination, safePost } from '../../lib/safe-post.js';
import { outboundHeld } from '../monitoring/hold.js';
import { writeAudit } from '../audit/audit.js';
import { Project } from '../projects/project.model.js';
import { requireReason } from '../projects/project.service.js';
import { WebhookDelivery } from './webhook.model.js';

const PURPOSE = 'project.webhook_secret';
export const OVERLAP_MS = 24 * 3_600_000;
const allowLocal = config.environment !== 'staging';

const MINUTE = 60_000;
/** Waits between tries: about 21 hours in total, so a night of downtime is survived. */
export const RETRY_MS = Object.freeze([10_000, 30_000, 2 * MINUTE, 10 * MINUTE, 30 * MINUTE, 120 * MINUTE, 360 * MINUTE, 720 * MINUTE]);
export const MAX_ATTEMPTS = RETRY_MS.length + 1;
export const LEASE_MS = MINUTE; // longer than one attempt can take
export const OVERDUE_MS = 5 * MINUTE;

const loadProject = (id, session) => Project.findOne({ _id: id, environment: config.environment }).session(session);

const auditFor = (project, actor, entry, session) =>
  writeAudit({ ...actor, entityType: 'project', entityId: String(project._id), projectId: project._id, ...entry }, session);

/** Set or clear the address for updates. Returns a new signing secret the first time, or null. */
export async function configureWebhook(projectId, { url, reason }, actor) {
  const note = requireReason(reason);
  const destination = String(url ?? '').trim() ? parseDestination(url, { allowLocal }) : null;
  const fresh = `hp_whsec_${randomToken(32)}`;
  return withTransaction(async (session) => {
    const project = await loadProject(projectId, session);
    const before = { webhookUrl: project.webhook?.url ?? null };
    const isNew = Boolean(destination) && !project.webhook;
    if (!destination) {
      project.webhook = null;
    } else if (isNew) {
      project.webhook = { url: destination, secretSealed: encrypt(fresh, PURPOSE) };
    } else {
      project.webhook.url = destination;
    }
    await project.save({ session });
    await auditFor(project, actor, { action: 'webhook.configure', before, after: { webhookUrl: destination }, reason: note }, session);
    return isNew ? fresh : null;
  });
}

/** Replace the signing secret. Updates carry both signatures for a day, so the project can switch without a gap. */
export async function rotateSecret(projectId, { reason }, actor) {
  const note = requireReason(reason);
  const fresh = `hp_whsec_${randomToken(32)}`;
  await withTransaction(async (session) => {
    const project = await loadProject(projectId, session);
    if (!project.webhook) {
      throw new AppError(409, 'NO_ENDPOINT', 'Set an address for updates first.');
    }
    const previousValidUntil = new Date(Date.now() + OVERLAP_MS);
    project.webhook.set({ previousSealed: project.webhook.secretSealed, previousValidUntil, secretSealed: encrypt(fresh, PURPOSE) });
    await project.save({ session });
    await auditFor(project, actor, { action: 'webhook.rotate_secret', after: { previousValidUntil }, reason: note }, session);
  });
  return fresh;
}

export const sign = (secret, timestamp, body) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

function signedHeaders(webhook, delivery, now) {
  const timestamp = Math.floor(now.getTime() / 1000);
  const sealed = [webhook.secretSealed];
  if (webhook.previousSealed && webhook.previousValidUntil > now) {
    sealed.push(webhook.previousSealed);
  }
  return {
    'Content-Type': 'application/json',
    'User-Agent': 'HelloPay-Webhooks/1',
    'X-HelloPay-Event-Id': delivery.eventId,
    'X-HelloPay-Timestamp': String(timestamp),
    'X-HelloPay-Signature': sealed.map((value) => sign(decrypt(value, PURPOSE), timestamp, delivery.body)).join(','),
  };
}

/** Take the next due delivery, leaving out projects that are being sent to right now. */
export async function claimDelivery(busyProjects = [], now = new Date()) {
  if (await outboundHeld()) {
    return null;
  }
  return WebhookDelivery.findOneAndUpdate(
    { environment: config.environment, state: { $in: ['queued', 'running'] }, dueAt: { $lte: now }, projectId: { $nin: busyProjects } },
    { $set: { state: 'running', lease: randomUUID(), dueAt: new Date(now.getTime() + LEASE_MS), lastAttemptAt: now }, $inc: { attempts: 1 } },
    { sort: { dueAt: 1, _id: 1 }, returnDocument: 'after' },
  );
}

// Answers that may change without anyone fixing anything.
const isTemporary = (status) => status >= 500 || [408, 425, 429].includes(status);
const PERMANENT = new Set(['DESTINATION_BLOCKED', 'INVALID_WEBHOOK_URL', 'NO_ENDPOINT', 'WORKER_STOPPED']);

/** Send one claimed delivery and store the outcome. A failure never touches the payment. */
export async function attemptDelivery(delivery, { post = safePost, now = new Date() } = {}) {
  let errorCode = null;
  let retry = false;
  try {
    if (delivery.attempts > MAX_ATTEMPTS) {
      throw Object.assign(new Error('Worker stopped during every attempt'), { code: 'WORKER_STOPPED' });
    }
    const project = await Project.findById(delivery.projectId);
    if (!project?.webhook) {
      throw Object.assign(new Error('No address'), { code: 'NO_ENDPOINT' });
    }
    const status = await post(project.webhook.url, { body: delivery.body, headers: signedHeaders(project.webhook, delivery, now), allowLocal });
    if (status < 200 || status > 299) {
      errorCode = `HTTP_${status}`;
      retry = isTemporary(status);
    }
  } catch (error) {
    errorCode = /^[A-Z][A-Z0-9_]{2,59}$/.test(error.code) ? error.code : 'SEND_FAILED';
    retry = !PERMANENT.has(errorCode);
  }

  const outcome = { lease: null, errorCode };
  if (!errorCode) {
    Object.assign(outcome, { state: 'sent', sentAt: new Date() });
  } else if (retry && delivery.attempts < MAX_ATTEMPTS) {
    const wait = RETRY_MS[delivery.attempts - 1] * (0.8 + Math.random() * 0.4); // spread retries after an outage
    Object.assign(outcome, { state: 'queued', dueAt: new Date(now.getTime() + wait) });
  } else {
    outcome.state = 'failed';
  }
  if (errorCode) {
    logger.warn('project update not delivered', { eventId: delivery.eventId, errorCode, attempt: delivery.attempts, final: outcome.state === 'failed' });
  }
  await WebhookDelivery.updateOne({ _id: delivery._id, state: 'running', lease: delivery.lease }, { $set: outcome });
  return outcome.state;
}

const RESTART = { state: 'queued', attempts: 0, lease: null, errorCode: null };

/** Send one finished update again. The event ID stays the same, so the project can recognise a repeat. */
export async function resendDelivery(id, actor) {
  if (!mongoose.isValidObjectId(id)) {
    throw notFound('That update does not exist.');
  }
  await withTransaction(async (session) => {
    const delivery = await WebhookDelivery.findOneAndUpdate(
      { _id: id, environment: config.environment, state: { $in: ['sent', 'failed'] } },
      { $set: { ...RESTART, dueAt: new Date() } },
      { session },
    );
    if (!delivery) {
      throw new AppError(409, 'ALREADY_QUEUED', 'That update is already waiting to be sent.');
    }
    await writeAudit(
      { ...actor, action: 'webhook.resend', entityType: 'webhook_delivery', entityId: delivery.eventId, projectId: delivery.projectId, before: { state: delivery.state, errorCode: delivery.errorCode } },
      session,
    );
  });
}

/** Send every failed update again, for use after a project was down or set up wrongly. */
export async function resendFailed(actor) {
  await withTransaction(async (session) => {
    const { modifiedCount } = await WebhookDelivery.updateMany(
      { environment: config.environment, state: 'failed' },
      { $set: { ...RESTART, dueAt: new Date() } },
      { session },
    );
    if (modifiedCount > 0) {
      await writeAudit({ ...actor, action: 'webhook.resend_failed', entityType: 'webhook_delivery', after: { count: modifiedCount } }, session);
    }
  });
}

/** Counts for the overview: updates that were given up, and updates that nothing is sending. */
export async function webhookHealth(now = new Date()) {
  const scope = { environment: config.environment };
  const [failed, overdue] = await Promise.all([
    WebhookDelivery.countDocuments({ ...scope, state: 'failed' }),
    WebhookDelivery.countDocuments({ ...scope, state: { $in: ['queued', 'running'] }, dueAt: { $lt: new Date(now.getTime() - OVERDUE_MS) } }),
  ]);
  return { failed, overdue };
}
