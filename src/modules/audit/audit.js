import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';
import { redact } from '../../lib/logger.js';

const schema = new mongoose.Schema(
  {
    environment: { type: String, required: true },
    actorType: { type: String, enum: ['user', 'project', 'customer', 'system'], required: true },
    actorId: { type: String, default: null },
    action: { type: String, required: true },
    outcome: { type: String, enum: ['success', 'denied', 'failure'], default: 'success' },
    entityType: String,
    entityId: String,
    projectId: { type: mongoose.ObjectId, default: null },
    before: mongoose.Mixed,
    after: mongoose.Mixed,
    reason: { type: String, maxlength: 500 },
    correlationId: String,
  },
  { collection: 'audit_logs', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
schema.index({ entityType: 1, entityId: 1, createdAt: -1 });
schema.index({ createdAt: -1 });
schema.index({ environment: 1, action: 1, _id: -1 });
schema.index({ environment: 1, actorId: 1, _id: -1 });
schema.plugin(appendOnly);

export const AuditLog = mongoose.model('AuditLog', schema);

/**
 * Append an audit entry. Pass `session` to commit it with the change it describes.
 * Failures propagate on purpose: an unaudited change must not succeed.
 */
export async function writeAudit(entry, session) {
  await AuditLog.create(
    [
      {
        ...entry,
        before: redact(entry.before),
        after: redact(entry.after),
        environment: config.environment,
      },
    ],
    { session },
  );
}
