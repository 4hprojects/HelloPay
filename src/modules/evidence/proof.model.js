import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment },
    paymentId: { type: mongoose.ObjectId, required: true },
    projectId: { type: mongoose.ObjectId, required: true },
    methodId: { type: mongoose.ObjectId, required: true },
    attempt: { type: Number, required: true },
    objectKey: { type: String, required: true },
    sha256: { type: String, required: true },
    mime: { type: String, required: true },
    bytes: { type: Number, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    inputReference: { type: String, required: true }, // exactly as the customer typed it
    late: { type: Boolean, required: true }, // sent after the session closed
  },
  { collection: 'proof_attempts', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
schema.index({ paymentId: 1, attempt: 1 }, { unique: true });
schema.index({ paymentId: 1, sha256: 1 }, { unique: true });
schema.index({ environment: 1, sha256: 1 }); // cross-project duplicate search arrives in HP-06
schema.plugin(appendOnly);

export const ProofAttempt = mongoose.model('ProofAttempt', schema);
