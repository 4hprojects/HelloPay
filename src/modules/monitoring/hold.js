// A restored copy knows nothing about what happened after its backup. It may also run next to the
// original. So it sends nothing and opens no checkout until a person has checked it.
import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { AppError } from '../../lib/errors.js';
import { writeAudit } from '../audit/audit.js';
import { ReceivingAccount } from '../capacity/capacity.model.js';
import { SystemState } from './monitor.model.js';

const _id = config.environment;

export const outboundHeld = async () => Boolean(await SystemState.exists({ _id, outboundHold: { $ne: null } }));

/** Stop outgoing updates and emails, and close every bank until its total is checked again. */
export async function holdAfterRestore(reason) {
  await withTransaction(async (session) => {
    await SystemState.updateOne({ _id }, { $set: { outboundHold: { since: new Date(), reason } } }, { session, upsert: true });
    await ReceivingAccount.updateMany({ environment: _id }, { $set: { needsCheck: true } }, { session });
    await writeAudit({ actorType: 'system', action: 'recovery.hold', entityType: 'system', entityId: _id, reason }, session);
  });
}

export async function releaseHold({ reason, codeConfirmed }, actor) {
  const note = String(reason ?? '').trim();
  if (note.length < 10 || note.length > 500) {
    throw new AppError(422, 'REASON_REQUIRED', 'Say what you checked: 10 to 500 characters.');
  }
  if (!codeConfirmed) {
    throw new AppError(422, 'CODE_REQUIRED', 'Enter a new code from your authenticator app.');
  }
  await withTransaction(async (session) => {
    const before = await SystemState.findOneAndUpdate({ _id, outboundHold: { $ne: null } }, { $set: { outboundHold: null } }, { session });
    if (!before) {
      throw new AppError(409, 'NOT_HELD', 'Sending is already on. Refresh the page.');
    }
    await writeAudit({ ...actor, action: 'recovery.release', entityType: 'system', entityId: _id, before: { since: before.outboundHold.since }, reason: note }, session);
  });
}
