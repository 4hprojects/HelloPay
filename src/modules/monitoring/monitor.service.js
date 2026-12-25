// Runs the checks once a minute from any process, and turns problems into alerts.
import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { isDuplicateKey } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { queueAlertEmail } from '../email/email.outbox.js';
import { collectProblems } from './checks.js';
import { checkIntegrity } from './integrity.js';
import { Alert, OperationRecord, SystemState, WorkerHeartbeat } from './monitor.model.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BEAT_MS = 30_000;
const REOPEN_MS = HOUR; // a problem that returns this soon is the same alert, without another email
const INTEGRITY_MS = 6 * HOUR;
const INTEGRITY_RETRY_MS = 30 * MINUTE;
const _id = config.environment;
const scope = { environment: config.environment };

/** Show that this worker is alive. */
export function startHeartbeat(kind) {
  const id = `${kind}-${randomUUID()}`;
  const startedAt = new Date();
  const beat = () =>
    WorkerHeartbeat.updateOne({ _id: id }, { $set: { ...scope, kind, startedAt, beatAt: new Date(), memoryMb: Math.round(process.memoryUsage().rss / 1_048_576) } }, { upsert: true })
      .catch((error) => logger.error('heartbeat failed', { kind, name: error.name }));
  setInterval(beat, BEAT_MS).unref();
  return beat();
}

/** Open, update and close alerts so that they match the problems seen now. */
export async function syncAlerts(problems, now = new Date()) {
  await withTransaction(async (session) => {
    const open = await Alert.find({ ...scope, closedAt: null }).session(session);
    const news = [];
    for (const item of problems) {
      let alert = open.find(({ key }) => key === item.key);
      alert ??= await Alert.findOne({ ...scope, key: item.key, closedAt: { $gt: new Date(now - REOPEN_MS) } }).sort({ closedAt: -1 }).session(session);
      const worse = !alert || item.level > alert.level;
      alert ??= new Alert({ key: item.key, openedAt: now });
      alert.set({ ...item, level: Math.max(item.level, alert.level ?? 0), lastSeenAt: now, closedAt: null });
      await alert.save({ session });
      if (worse && item.severity !== 'info') {
        news.push(alert);
      }
    }
    const seen = problems.map(({ key }) => key);
    await Alert.updateMany({ ...scope, closedAt: null, key: { $nin: seen } }, { $set: { closedAt: now } }, { session });
    if (news.length > 0) {
      await queueAlertEmail(news, now, session);
    }
  });
}

/** Compare the financial records. A comparison that breaks is recorded, so that it becomes an alert instead of stopping all of them. */
async function runIntegrity(now, check) {
  const last = await OperationRecord.findOne({ ...scope, kind: 'integrity' }).sort({ createdAt: -1 }).lean();
  if (last && now - last.createdAt < (last.unfinished ? INTEGRITY_RETRY_MS : INTEGRITY_MS)) {
    return;
  }
  let result;
  try {
    result = await check();
  } catch (error) {
    logger.error('financial record check failed', { name: error.name, errorCode: error.code });
    await OperationRecord.create({ kind: 'integrity', ok: false, unfinished: true, detail: `The check stopped: ${error.name}` });
    return;
  }
  const { problems, checked } = result;
  for (const { rule, id, detail } of problems.slice(0, 20)) {
    logger.error('financial records do not agree', { rule, id, detail });
  }
  await OperationRecord.create({ kind: 'integrity', ok: problems.length === 0, detail: problems.length ? `${problems.length} problems, first: ${problems[0].id} ${problems[0].detail}`.slice(0, 300) : `${checked.payments} payments and ${checked.months} bank months agree` });
}

/** One run. Processes share a lease, so several of them still make one run a minute. */
export async function runMonitor(now = new Date(), { force = false, check = checkIntegrity } = {}) {
  try {
    const mine = await SystemState.updateOne({ _id, ...(force ? {} : { $or: [{ nextRunAt: null }, { nextRunAt: { $lte: now } }] }) }, { $set: { nextRunAt: new Date(now.getTime() + MINUTE) } }, { upsert: true });
    if (!mine.modifiedCount && !mine.upsertedCount) {
      return false;
    }
  } catch (error) {
    if (isDuplicateKey(error)) {
      return false; // not due yet
    }
    throw error;
  }
  await runIntegrity(now, check);
  await syncAlerts(await collectProblems(now), now);
  await SystemState.updateOne({ _id }, { $set: { lastRunAt: now } });
  return true;
}

/** Keep monitoring in this process. The first run waits, so that all processes can start. */
export function startMonitor() {
  const run = () => runMonitor().catch((error) => logger.error('monitoring failed', { name: error.name, errorCode: error.code }));
  setInterval(run, MINUTE).unref();
}
