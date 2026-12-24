import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

/** Proof that a verified payment stands on one actual bank credit, used by no other payment. */
const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment },
    paymentId: { type: mongoose.ObjectId, required: true },
    bankTransactionId: { type: mongoose.ObjectId, required: true },
    allocatedMinor: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    currency: { type: String, required: true },
    approvedBy: { type: String, required: true },
  },
  { collection: 'transaction_allocations', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
schema.index({ paymentId: 1 }, { unique: true });
schema.index({ bankTransactionId: 1 }, { unique: true });
schema.plugin(appendOnly);

export const TransactionAllocation = mongoose.model('TransactionAllocation', schema);
