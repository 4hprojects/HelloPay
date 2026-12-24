// Sends queued emails without passing the account's daily or monthly quota.
//
// The provider reports what the whole account has used, including other projects. A send that HelloPay
// started may not be in that number yet, so it is counted on top until a later report must include it.
// This can count one email twice for a minute. It never counts one too few of our own.
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { Alert } from '../monitoring/monitor.model.js';
import { outboundHeld } from '../monitoring/hold.js';
import { AppError, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { writeAudit } from '../audit/audit.js';
import { Payment } from '../payments/payment.model.js';
import { MAX_ATTEMPTS, RETRY_MS } from '../webhooks/webhook.service.js';
import { EmailEvent, EmailMessage, EmailUsage } from './email.model.js';
import { isStillTrue, openEmail } from './email.outbox.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
export const FROM = 'HelloPay <payments@hellopay.invalid>'; // a real sender address needs a verified domain
export const FRESH_MS = MINUTE; // how old a usage report may be when sending
const SETTLE_MS = MINUTE; // how long an accepted email may be missing from a usage report
const DISPLAY_MS = 5 * MINUTE;
export const LEASE_MS = 2 * MINUTE; // longer than one attempt can take
export const KEY_LIFE_MS = 23 * HOUR; // the provider forgets idempotency keys after 24 hours
export const OVERDUE_MS = 5 * MINUTE;
const WAITING = ['queued', 'waiting_quota', 'sending'];
const SYSTEM = { actorType: 'system', actorId: null };
const ACCOUNT = config.environment;
const scope = { environment: config.environment };
const after = (now, ms) => new Date(now.getTime() + ms);

const readWindow = (value, now, limitRequired) => {
  const resetsAt = new Date(value?.resets_at ?? NaN);
  const limit = value?.limit ?? null;
  if (!Number.isSafeInteger(value?.used) || value.used < 0 || !(resetsAt > now) || (limit === null ? limitRequired : !Number.isSafeInteger(limit) || limit < 0)) {
    throw Object.assign(new Error('Usage report not understood'), { code: 'USAGE_INVALID' });
  }
  return { used: value.used, limit, resetsAt };
};

/** Ask the provider what the account has used. Without a clear answer nothing is sent. */
export async function refreshUsage(provider, now = new Date()) {
  await EmailUsage.updateOne({ _id: ACCOUNT }, { $setOnInsert: { version: 0 } }, { upsert: true });
  try {
    const { emails } = await provider.usage(now);
    const [daily, monthly] = [readWindow(emails?.daily, now, false), readWindow(emails?.monthly, now, true)];
    // An answer that was asked for earlier never replaces a newer one.
    await EmailUsage.updateOne({ _id: ACCOUNT, $or: [{ takenAt: null }, { takenAt: { $lt: now } }] }, { $set: { daily, monthly, takenAt: now } });
    return true;
  } catch (error) {
    logger.warn('email usage unknown', { errorCode: error.code ?? error.name });
    await EmailUsage.updateOne(
      { _id: ACCOUNT, $or: [{ blockedUntil: null }, { blockedUntil: { $lte: now } }] },
      { $set: { blockedUntil: after(now, MINUTE), blockedReason: 'USAGE_UNKNOWN' } },
    );
    return false;
  }
}

const isFresh = (usage, now) => Boolean(usage?.takenAt) && now - usage.takenAt < FRESH_MS && usage.daily.resetsAt > now && usage.monthly.resetsAt > now;

/** Why another email cannot go out now, or null. */
async function findBlock(usage, needed, now, session) {
  const count = (filter) => EmailMessage.countDocuments({ ...scope, ...filter }).session(session);
  const held = await count({ 'permit.state': 'held' });
  const settling = await count({ 'permit.state': 'used', 'permit.usedAt': { $gt: new Date(usage.takenAt - SETTLE_MS) } });
  const windows = [
    ['MONTHLY', usage.monthly, config.emailMonthlyCap, await count({ 'permit.state': 'used', 'permit.month': usage.monthly.resetsAt })],
    ['DAILY', usage.daily, config.emailDailyCap, await count({ 'permit.state': 'used', 'permit.day': usage.daily.resetsAt })],
  ];
  let block = null;
  for (const [reason, { used, limit, resetsAt }, ownCap, ownUsed] of windows) {
    const cap = Math.min(ownCap, limit ?? Infinity);
    if (Math.max(used, ownUsed) >= cap) {
      return { blockedReason: reason, blockedUntil: resetsAt };
    }
    if (Math.max(used + settling, ownUsed) + held + needed > cap) {
      block = { blockedReason: 'SETTLING', blockedUntil: after(now, MINUTE) }; // the next report may show room
    }
  }
  return block;
}

const releasePermit = { 'permit.state': 'none', 'permit.since': null };
const usePermit = (now) => ({ 'permit.state': 'used', 'permit.usedAt': now });

/**
 * Take the next due email together with one send from the quota, in one transaction.
 * Returns { email }, or { status } when nothing can be sent now.
 */
export async function claimEmail(now = new Date()) {
  const due = { ...scope, state: { $in: WAITING }, dueAt: { $lte: now } };
  if (!(await EmailMessage.exists(due)) || (await outboundHeld())) {
    return { status: 'idle' };
  }
  return withTransaction(async (session) => {
    const usage = await EmailUsage.findOneAndUpdate({ _id: ACCOUNT }, { $inc: { version: 1 } }, { session, returnDocument: 'after' });
    const hold = async () => {
      await EmailMessage.updateMany({ ...due, state: 'queued' }, { $set: { state: 'waiting_quota' } }, { session });
      return { status: 'blocked' };
    };
    if (usage?.blockedUntil > now) {
      return hold();
    }
    if (!isFresh(usage, now)) {
      return { status: 'usage' };
    }
    const email = await EmailMessage.findOne(due).sort({ _id: 1 }).session(session);
    if (!email) {
      return { status: 'idle' };
    }
    const held = email.permit.state === 'held'; // an earlier try may have gone out
    const finish = async (state, errorCode) => {
      email.set({ state, errorCode, lease: null, ...(held ? usePermit(now) : {}) });
      await email.save({ session });
      await writeAudit({ ...SYSTEM, action: `email.${state}`, entityType: 'email', entityId: String(email._id), projectId: email.projectId, after: { purpose: email.purpose, errorCode } }, session);
      return { status: state };
    };
    const current = email.purpose === 'alert'
      ? await Alert.exists({ _id: { $in: email.alertIds }, closedAt: null }).session(session)
      : isStillTrue(email, await Payment.findById(email.paymentId).session(session));
    if (!current) {
      return finish('suppressed', held ? 'MAY_HAVE_BEEN_SENT' : 'NO_LONGER_TRUE');
    }
    if (held && now - email.permit.since > KEY_LIFE_MS) {
      return finish('failed', 'OUTCOME_UNKNOWN'); // trying again could send it twice
    }
    if (email.attempts >= MAX_ATTEMPTS) {
      return finish('failed', held ? 'OUTCOME_UNKNOWN' : 'GAVE_UP');
    }
    const block = await findBlock(usage, held ? 0 : 1, now, session);
    if (block) {
      await EmailUsage.updateOne({ _id: ACCOUNT }, { $set: block }, { session });
      return hold();
    }
    email.set({ state: 'sending', lease: randomUUID(), attempts: email.attempts + 1, lastAttemptAt: now, dueAt: after(now, LEASE_MS) });
    if (!held) {
      email.set({ 'permit.state': 'held', 'permit.since': now });
    }
    email.set({ 'permit.day': usage.daily.resetsAt, 'permit.month': usage.monthly.resetsAt });
    await email.save({ session });
    return { status: 'claimed', email };
  });
}

/** Put a failed send into one group. `sent: 'maybe'` means the permit must stay taken. */
export function classifyFailure({ status, name, code }) {
  if (status === 429 && ['daily_quota_exceeded', 'monthly_quota_exceeded'].includes(name)) {
    return { kind: 'quota', sent: 'no' };
  }
  if (status === 429) {
    return { kind: 'retry', sent: 'no' };
  }
  if (status === 401 || status === 403) {
    return { kind: 'account', sent: 'no' }; // key or domain: every other email would fail the same way
  }
  if (status === 409) {
    return name === 'invalid_idempotent_request' ? { kind: 'permanent', sent: 'maybe' } : { kind: 'retry', sent: 'maybe' };
  }
  if (status >= 400 && status < 500 && status !== 408) {
    return { kind: 'permanent', sent: 'no' };
  }
  if (!status && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return { kind: 'retry', sent: 'no' };
  }
  return { kind: 'retry', sent: 'maybe' }; // timeouts, dropped connections and server errors
}

const errorCodeOf = (error) => {
  const code = String(error.status ? error.name : (error.code ?? 'SEND_FAILED')).toUpperCase();
  return /^[A-Z][A-Z0-9_]{2,59}$/.test(code) ? code : 'SEND_FAILED';
};

async function blockForQuota(monthly, now, session = null) {
  const usage = await EmailUsage.findById(ACCOUNT).session(session).lean();
  const resetsAt = (monthly ? usage?.monthly : usage?.daily)?.resetsAt;
  await EmailUsage.updateOne({ _id: ACCOUNT }, { $set: { blockedReason: monthly ? 'MONTHLY' : 'DAILY', blockedUntil: resetsAt > now ? resetsAt : after(now, 15 * MINUTE) } }, { session });
}

/** Send one claimed email and store the outcome. A failure never touches the payment. */
export async function attemptEmail(email, provider, now = new Date()) {
  const { html, text, subject, replyTo } = openEmail(email);
  const tag = `${email._id}-${email.round}`;
  let outcome;
  try {
    const { id } = await provider.send({ from: FROM, to: email.to, subject, html, text, ...(replyTo ? { replyTo } : {}), tags: { hellopay_email: tag }, idempotencyKey: `hellopay/${tag}` }, now);
    outcome = { state: 'accepted', providerId: id, acceptedAt: now, errorCode: null, ...usePermit(now) };
  } catch (error) {
    const { kind, sent } = classifyFailure(error);
    const errorCode = errorCodeOf(error);
    logger.warn('email not sent', { emailId: String(email._id), errorCode, attempt: email.attempts, kind });
    outcome = { errorCode, ...(sent === 'no' ? releasePermit : {}) };
    if (kind === 'quota') {
      await blockForQuota(error.name === 'monthly_quota_exceeded', now);
      Object.assign(outcome, { state: 'waiting_quota', dueAt: now, attempts: email.attempts - 1 });
    } else if (kind === 'account') {
      await EmailUsage.updateOne({ _id: ACCOUNT }, { $set: { blockedReason: 'ACCOUNT', blockedUntil: after(now, 15 * MINUTE) } });
      Object.assign(outcome, { state: 'waiting_quota', dueAt: now, attempts: email.attempts - 1 });
    } else if (kind === 'permanent') {
      Object.assign(outcome, { state: 'failed', ...(sent === 'maybe' ? { errorCode: 'OUTCOME_UNKNOWN', ...usePermit(now) } : {}) });
    } else {
      const wait = (RETRY_MS[email.attempts - 1] ?? RETRY_MS.at(-1)) * (0.8 + Math.random() * 0.4);
      Object.assign(outcome, { state: 'queued', dueAt: after(now, Math.max(wait, (error.retryAfter ?? 0) * SECOND)) });
    }
  }
  await EmailMessage.updateOne({ _id: email._id, state: 'sending', lease: email.lease }, { $set: { ...outcome, lease: null } });
  return outcome.state;
}

/** One step of the worker. Returns what happened. */
export async function sendNextEmail(provider, now = new Date()) {
  let claim = await claimEmail(now);
  if (claim.status === 'usage' && (await refreshUsage(provider, now))) {
    claim = await claimEmail(now);
  }
  if (claim.email) {
    return attemptEmail(claim.email, provider, now);
  }
  if (['idle', 'blocked'].includes(claim.status)) {
    const usage = await EmailUsage.findById(ACCOUNT).lean();
    if (!(usage?.takenAt > after(now, -DISPLAY_MS)) && !(usage?.blockedReason === 'USAGE_UNKNOWN' && usage.blockedUntil > now)) {
      await refreshUsage(provider, now); // keeps the numbers on the admin page current
    }
  }
  return claim.status;
}

const REPORTS = Object.freeze({
  'email.sent': 'accepted',
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.suppressed': 'bounced',
  'email.failed': 'failed',
  'email.complained': 'delivered',
});

/** Apply a verified delivery report. It also settles an email whose send had no answer. */
export async function applyReport(id, { type, data }, now = new Date()) {
  const [, emailId, round] = /^([0-9a-f]{24})-(\d{1,6})$/.exec(data?.tags?.hellopay_email ?? '') ?? [];
  const reported = Object.hasOwn(REPORTS, type) ? REPORTS[type] : null;
  if (!emailId || !reported) {
    return 'ignored'; // another project on the same account, or a type that changes nothing
  }
  return withTransaction(async (session) => {
    const email = await EmailMessage.findOne({ _id: emailId, ...scope, round: Number(round) }).session(session);
    if (!email) {
      return 'ignored';
    }
    if (await EmailEvent.exists({ _id: id }).session(session)) {
      return 'duplicate';
    }
    const reason = String(data.failed?.reason ?? data.bounce?.type ?? data.suppressed?.type ?? '').slice(0, 80) || null;
    await EmailEvent.create([{ _id: id, type, emailId: email._id, reason }], { session });
    // Reports can arrive in any order: a bounce is final, and "sent" never hides a later result.
    const quota = /^reached_(daily|monthly)_quota$/.exec(reason ?? '')?.[1];
    if (type === 'email.failed' && quota && !['delivered', 'bounced'].includes(email.state)) {
      // The provider dropped it for quota after accepting it. Wait for the reset, then send it as a new email.
      email.set({ state: 'waiting_quota', lease: null, providerId: null, acceptedAt: null, errorCode: reason.toUpperCase(), attempts: 0, dueAt: now, round: email.round + 1, ...releasePermit });
      await email.save({ session });
      await blockForQuota(quota === 'monthly', now, session);
      return 'applied';
    }
    const final = email.state === 'bounced' || (email.state === 'delivered' && ['accepted', 'failed'].includes(reported));
    if (!final) {
      email.set({ state: reported, lease: null, providerId: email.providerId ?? data.email_id ?? null, errorCode: null, acceptedAt: email.acceptedAt ?? now });
      if (email.permit.state !== 'used') {
        email.set(usePermit(now));
      }
      if (reported === 'failed') {
        email.errorCode = 'PROVIDER_FAILED';
      } else if (reported === 'bounced') {
        email.errorCode = type === 'email.suppressed' ? 'ON_SUPPRESSION_LIST' : 'BOUNCED';
      }
    }
    if (type === 'email.complained') {
      email.complainedAt = now;
    }
    await email.save({ session });
    return 'applied';
  });
}

/** Queue a failed email again. The caller has warned that it may arrive twice when the outcome is unknown. */
export async function retryEmail(id, actor) {
  if (!mongoose.isValidObjectId(id)) {
    throw notFound('That email does not exist.');
  }
  await withTransaction(async (session) => {
    const email = await EmailMessage.findOneAndUpdate(
      { _id: id, ...scope, state: 'failed' },
      { $set: { state: 'queued', attempts: 0, errorCode: null, dueAt: new Date(), providerId: null, acceptedAt: null, ...releasePermit }, $inc: { round: 1 } },
      { session },
    );
    if (!email) {
      throw new AppError(409, 'NOT_FAILED', 'Only a failed email can be sent again. Refresh the page.');
    }
    await writeAudit({ ...actor, action: 'email.retry', entityType: 'email', entityId: String(email._id), projectId: email.projectId, before: { errorCode: email.errorCode } }, session);
  });
}

/** Lift a pause after the cause was fixed. The worker asks for new usage numbers before it sends. */
export async function recheckUsage(actor) {
  await withTransaction(async (session) => {
    const before = await EmailUsage.findOneAndUpdate({ _id: ACCOUNT }, { $set: { blockedUntil: null, blockedReason: null, takenAt: null } }, { session });
    await writeAudit({ ...actor, action: 'email.recheck_usage', entityType: 'email_usage', entityId: ACCOUNT, before: { blockedReason: before?.blockedReason ?? null } }, session);
  });
}

/** Numbers for the overview and the email page. */
export async function emailHealth(now = new Date()) {
  const usage = await EmailUsage.findById(ACCOUNT).lean();
  const [groups, oldest, overdue, sentSince] = await Promise.all([
    EmailMessage.aggregate([{ $match: scope }, { $group: { _id: '$state', count: { $sum: 1 } } }]),
    EmailMessage.findOne({ ...scope, state: { $in: WAITING } }, { createdAt: 1 }).sort({ _id: 1 }).lean(),
    EmailMessage.countDocuments({ ...scope, state: { $in: ['queued', 'sending'] }, dueAt: { $lt: after(now, -OVERDUE_MS) } }),
    usage?.takenAt ? EmailMessage.countDocuments({ ...scope, 'permit.state': 'used', 'permit.usedAt': { $gte: usage.takenAt } }) : 0,
  ]);
  const counts = Object.fromEntries(groups.map(({ _id, count }) => [_id, count]));
  const window = (value, cap) => (value ? { ...value, used: value.used + sentSince, cap: Math.min(cap, value.limit ?? Infinity), over: value.resetsAt <= now } : null);
  return {
    counts,
    waiting: WAITING.reduce((total, state) => total + (counts[state] ?? 0), 0),
    oldestWaiting: oldest?.createdAt ?? null,
    overdue,
    blocked: usage?.blockedUntil > now ? { reason: usage.blockedReason, until: usage.blockedUntil } : null,
    takenAt: usage?.takenAt ?? null,
    daily: window(usage?.daily, config.emailDailyCap),
    monthly: window(usage?.monthly, config.emailMonthlyCap),
  };
}
