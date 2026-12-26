// What can go wrong, in words that say what to do. Each check returns the problems it sees now.
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { config } from '../../config/index.js';
import { formatDate, formatMoney } from '../../lib/present.js';
import { BankTransaction, ReceivingAccount } from '../capacity/capacity.model.js';
import { capacityOf, countersMatch } from '../capacity/capacity.service.js';
import { emailHealth } from '../email/email.service.js';
import { EmailMessage } from '../email/email.model.js';
import { OcrJob } from '../ocr/ocr.model.js';
import { Payment } from '../payments/payment.model.js';
import { ApiCredential, Project } from '../projects/project.model.js';
import { ADAPTERS } from '../providers/providers.js';
import { PaymentMethod } from '../providers/method.model.js';
import { REVIEW_STATES } from '../review/review.service.js';
import { webhookHealth } from '../webhooks/webhook.service.js';
import { OperationRecord, SEVERITIES, SystemState, WorkerHeartbeat, WORKERS } from './monitor.model.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const BEAT_LIMIT_MS = 2 * MINUTE;
const scope = { environment: config.environment };
const many = (count, one, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;
const problem = (key, severity, title, detail, link, level = SEVERITIES.indexOf(severity)) => ({ key, severity, title, detail, link, level });

async function workers(now) {
  const alive = await WorkerHeartbeat.distinct('kind', { ...scope, beatAt: { $gt: new Date(now - BEAT_LIMIT_MS) } });
  const effect = { receipts: 'New receipts are not read, so they do not reach the queue.', notifier: 'Projects and customers get no messages, and overdue checkouts stay open.' };
  return Object.keys(WORKERS).filter((kind) => !alive.includes(kind)).map((kind) => problem(`worker.${kind}`, 'critical', `${WORKERS[kind]} is not running`, effect[kind], '/admin/health'));
}

async function receipts(now) {
  const [late, failed] = await Promise.all([
    OcrJob.countDocuments({ ...scope, state: { $in: ['queued', 'running'] }, dueAt: { $lt: new Date(now - 5 * MINUTE) } }),
    OcrJob.countDocuments({ ...scope, state: 'failed', updatedAt: { $gt: new Date(now - DAY) } }),
  ]);
  return [
    ...(late ? [problem('receipts.late', 'warning', `${many(late, 'receipt')} waited over 5 minutes`, 'Check that the receipt worker is running.', '/admin/health')] : []),
    ...(failed ? [problem('receipts.failed', 'info', `${many(failed, 'receipt')} could not be read in the last day`, 'Read the image on the payment page yourself.', '/admin/review')] : []),
  ];
}

async function reviews(now) {
  const old = await Payment.countDocuments({ ...scope, state: { $in: REVIEW_STATES }, updatedAt: { $lt: new Date(now - DAY) } });
  return old ? [problem('review.old', 'warning', `${many(old, 'payment')} waited over a day for a decision`, 'Customers are waiting for an answer.', '/admin/review')] : [];
}

async function updates(now) {
  const { failed, overdue } = await webhookHealth(now);
  return [
    ...(failed ? [problem('updates.failed', 'warning', `${many(failed, 'project update')} not delivered`, 'Fix the project, then send them again.', '/admin/updates')] : []),
    ...(overdue ? [problem('updates.late', 'warning', `${many(overdue, 'project update')} waited over 5 minutes`, 'Check the notification worker.', '/admin/updates')] : []),
  ];
}

async function emails(now) {
  const { counts, blocked, overdue } = await emailHealth(now);
  const bounced = await EmailMessage.countDocuments({ ...scope, state: 'bounced', updatedAt: { $gt: new Date(now - DAY) } });
  const pause = {
    DAILY: ['warning', 'The daily email limit is used up'],
    MONTHLY: ['critical', 'The monthly email limit is used up'],
    ACCOUNT: ['critical', 'The email provider refuses the key or sender address'],
    USAGE_UNKNOWN: ['warning', 'The email provider does not report its usage'],
  }[blocked?.reason];
  return [
    ...(pause ? [problem(`emails.${blocked.reason.toLowerCase()}`, pause[0], pause[1], `Emails wait until ${formatDate(blocked.until)}.`, '/admin/emails')] : []),
    ...(counts.failed ? [problem('emails.failed', 'warning', `${many(counts.failed, 'email')} failed`, 'Open the email to see why and send it again.', '/admin/emails')] : []),
    ...(bounced ? [problem('emails.bounced', 'info', `${many(bounced, 'email')} bounced in the last day`, 'Those customers did not get their message.', '/admin/emails')] : []),
    ...(overdue && !blocked ? [problem('emails.late', 'warning', `${many(overdue, 'email')} waited over 5 minutes`, 'Check the notification worker.', '/admin/emails')] : []),
  ];
}

const USAGE_LEVELS = [[100, 'critical'], [95, 'critical'], [90, 'critical'], [80, 'warning'], [75, 'info']];

async function banks(now) {
  const found = [];
  for (const provider of await PaymentMethod.distinct('provider', { ...scope, enabled: true })) {
    if (ADAPTERS[provider].kind !== 'manual_qr') {
      continue;
    }
    const { name } = ADAPTERS[provider];
    const link = `/admin/limits/${provider}`;
    const { account, period, fresh, usedPercent } = await capacityOf(provider, { now });
    if (!fresh && !account.paused) {
      found.push(problem(`bank.check.${provider}`, 'warning', `${name} is closed to new checkouts`, account.reconciledThrough ? `Its total was last checked up to ${formatDate(account.reconciledThrough)}. Check it again.` : 'Its total was never checked.', link));
    }
    const [level, severity] = USAGE_LEVELS.find(([percent]) => usedPercent >= percent) ?? [];
    if (level) {
      found.push(problem(`bank.usage.${provider}`, severity, `${name} used ${usedPercent}% of its monthly limit`, usedPercent >= 100 ? 'New checkouts are closed for this bank.' : 'New checkouts close when no room is left.', link, level));
    }
    if (period.grossMinor > account.capMinor) {
      found.push(problem(`bank.over.${provider}`, 'critical', `${name} received more than its monthly limit`, `Recorded: ${formatMoney(period.grossMinor, account.currency)}. Decide whether money must be returned.`, link));
    }
    if (!(await countersMatch(account._id, period.periodKey))) {
      found.push(problem(`bank.counters.${provider}`, 'critical', `${name} usage numbers do not match its entries`, 'Do not open this bank. Contact the developer.', link));
    }
  }
  return found;
}

async function credits(now) {
  const accounts = await ReceivingAccount.distinct('_id', scope);
  const unknown = { accountId: { $in: accounts }, direction: 'in', classification: 'unknown', voidedAt: null };
  const [all, old] = await Promise.all([BankTransaction.countDocuments(unknown), BankTransaction.countDocuments({ ...unknown, createdAt: { $lt: new Date(now - DAY) } })]);
  return all ? [problem('credits.unknown', old ? 'warning' : 'info', `${many(all, 'bank credit')} not explained`, 'Find out who paid. It may be a customer who is still waiting.', '/admin/limits')] : [];
}

const KEY_WARNING_MS = 14 * DAY;
const KEY_CRITICAL_MS = 3 * DAY;

/** Project keys in use that end soon. A key that its replacement took over is left out. */
async function keys(now) {
  const projects = new Map((await Project.find({ ...scope, enabled: true }).select('name').lean()).map((project) => [String(project._id), project.name]));
  const all = await ApiCredential.find({ ...scope, revokedAt: null, projectId: { $in: [...projects.keys()] } }).lean();
  const ending = all.filter((key) => key.lastUsedAt && key.expiresAt - now < KEY_WARNING_MS);
  const replaced = (key) => now - key.lastUsedAt > 7 * DAY && all.some((other) => other.projectId.equals(key.projectId) && other.lastUsedAt && other.expiresAt - now >= KEY_WARNING_MS);
  return ending.filter((key) => !replaced(key)).map((key) => {
    const urgent = key.expiresAt - now <= KEY_CRITICAL_MS;
    const name = `Key "${key.label}" of ${projects.get(String(key.projectId))}`;
    return problem(`project.key.${key._id}`, urgent ? 'critical' : 'warning', key.expiresAt <= now ? `${name} has expired` : `${name} expires on ${formatDate(key.expiresAt)}`, 'Its checkout stops without a valid key. Create a new key, switch the project over, then revoke this one.', `/admin/projects/${key.projectId}`);
  });
}

/** What the newest copy attempt and the newest good one say about the copies on another service. */
export function offsiteProblems(latest, good, now) {
  const age = good ? now - good.createdAt : Infinity;
  if (latest?.ok && age <= DAY + 2 * HOUR) {
    return [];
  }
  const title = !good ? 'No backup was copied off this machine yet' : latest.ok ? 'The last off-site backup copy is over a day old' : 'The last off-site backup copy failed';
  return [problem('offsite.old', good && age > 2 * DAY ? 'critical' : 'warning', title, 'Run staging.sh offsite, then read staging.sh logs offsite.', '/admin/health')];
}

async function recovery(now) {
  const last = (kind) => OperationRecord.findOne({ ...scope, kind }).sort({ createdAt: -1 }).lean();
  const [state, backup, test, integrity, lastTry] = await Promise.all([SystemState.findById(config.environment).lean(), OperationRecord.findOne({ ...scope, kind: 'backup', ok: true }).sort({ createdAt: -1 }).lean(), last('restore_test'), OperationRecord.findOne({ ...scope, kind: 'integrity', unfinished: { $ne: true } }).sort({ createdAt: -1 }).lean(), last('integrity')]);
  const found = [];
  if (state?.outboundHold) {
    found.push(problem('recovery.hold', 'critical', 'This is a restored copy: sending is off', 'Follow the restore steps, then turn sending on.', '/admin/health'));
  }
  const age = backup ? now - backup.createdAt : Infinity;
  if (age > DAY + 2 * HOUR) { // a daily job needs some room
    found.push(problem('backup.old', age > 2 * DAY && backup ? 'critical' : 'warning', backup ? 'The last backup is over a day old' : 'There is no backup yet', `Run ${config.environment === 'staging' ? 'staging.sh backup' : 'npm run db:backup'}.`, '/admin/health'));
  }
  if (config.offsiteBackups) {
    const [latest, good] = await Promise.all([last('offsite'), OperationRecord.findOne({ ...scope, kind: 'offsite', ok: true }).sort({ createdAt: -1 }).lean()]);
    found.push(...offsiteProblems(latest, good, now));
  }
  if (test && !test.ok) {
    found.push(problem('restore.failed', 'critical', 'The last restore test failed', test.detail, '/admin/health'));
  } else if (!test || now - test.createdAt > 31 * DAY) {
    found.push(problem('restore.old', 'info', test ? 'The last restore test is over a month old' : 'No restore test is recorded', `Run ${config.environment === 'staging' ? 'staging.sh restore-test' : 'npm run db:rehearse'}.`, '/admin/health'));
  }
  if (integrity && !integrity.ok) {
    found.push(problem('integrity.failed', 'critical', 'Financial records do not agree', `${integrity.detail}. Stop approving payments and contact the developer.`, '/admin/health'));
  }
  if (lastTry?.unfinished) {
    found.push(problem('integrity.unfinished', 'critical', 'The financial record check does not work', 'Nobody knows now whether the records agree. It tries again every 30 minutes. If this stays, contact the developer.', '/admin/health'));
  }
  return found;
}

async function machine() {
  const found = [];
  const disk = await statfs(config.evidenceDir).catch(() => statfs('.'));
  const free = disk.bavail / disk.blocks;
  if (free < 0.1) {
    found.push(problem('machine.disk', free < 0.05 ? 'critical' : 'warning', `Only ${Math.floor(free * 100)}% of the disk is free`, 'New proof images need space.', '/admin/health'));
  }
  if (os.freemem() / os.totalmem() < 0.05) {
    found.push(problem('machine.memory', 'warning', 'The server is almost out of memory', 'Checkout and receipt reading may stop.', '/admin/health'));
  }
  if (os.loadavg()[2] > 2 * os.availableParallelism()) {
    found.push(problem('machine.load', 'warning', 'The server has been overloaded for 15 minutes', 'Checkout may be slow.', '/admin/health'));
  }
  return found;
}

export const CHECKS = { workers, receipts, reviews, updates, emails, banks, credits, keys, recovery, machine };

/** Run every check. A check that breaks is itself a problem, never silence. */
export async function collectProblems(now = new Date(), checks = CHECKS) {
  const results = await Promise.allSettled(Object.values(checks).map((check) => check(now)));
  return results.flatMap((result, index) =>
    result.status === 'fulfilled'
      ? result.value
      : [problem(`monitor.${Object.keys(checks)[index]}`, 'critical', `The "${Object.keys(checks)[index]}" health check does not work`, 'Contact the developer.', '/admin/health')]);
}
