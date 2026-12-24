import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';
import { SEVERITIES } from './rules.js';

const text = { type: String, required: true };

/** What the checks said about one proof when it was read. Later rule versions add records and never replace one. */
const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment },
    proofId: { type: mongoose.ObjectId, required: true },
    paymentId: { type: mongoose.ObjectId, required: true },
    projectId: { type: mongoose.ObjectId, required: true },
    version: text, // parser and rules
    risk: { type: String, enum: SEVERITIES, required: true },
    findings: { type: [{ _id: false, rule: text, severity: { type: String, enum: SEVERITIES, required: true }, code: text, message: text }], default: [] },
    parsedSealed: text, // encrypted fields read from the receipt
    // Keyed hashes for finding the same receipt elsewhere. Null when the value was not readable.
    typedTag: { type: String, default: null },
    readTag: { type: String, default: null },
    detailTag: { type: String, default: null },
  },
  { collection: 'proof_checks', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
schema.index({ proofId: 1, version: 1 }, { unique: true });
for (const tag of ['typedTag', 'readTag', 'detailTag']) {
  schema.index({ environment: 1, [tag]: 1 }, { partialFilterExpression: { [tag]: { $type: 'string' } } });
}
schema.plugin(appendOnly);

export const ProofCheck = mongoose.model('ProofCheck', schema);
