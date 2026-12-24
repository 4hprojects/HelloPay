import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

const fixed = (type, extra = {}) => ({ type, required: true, immutable: true, ...extra });

/** A refund that a person sends from the bank. HelloPay never moves money. */
const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    paymentId: fixed(mongoose.ObjectId),
    projectId: fixed(mongoose.ObjectId),
    amountMinor: fixed(Number, { min: 1, validate: Number.isSafeInteger }),
    currency: fixed(String),
    reason: fixed(String, { maxlength: 500 }),
    destination: fixed(String, { maxlength: 80 }), // where the original money came from; never a full account number
    requestedBy: fixed(String),
    state: { type: String, enum: ['requested', 'sent', 'cancelled'], default: 'requested' },
    bankTransactionId: { type: mongoose.ObjectId, default: null }, // the actual outgoing transfer
    closedBy: { type: String, default: null },
    closedAt: { type: Date, default: null },
  },
  { collection: 'refunds', timestamps: true, versionKey: false },
);
schema.index({ paymentId: 1 }, { name: 'one_open_refund', unique: true, partialFilterExpression: { state: 'requested' } });
schema.index({ bankTransactionId: 1 }, { unique: true, partialFilterExpression: { bankTransactionId: { $type: 'objectId' } } });
schema.index({ paymentId: 1, createdAt: 1 });
schema.plugin(appendOnly, { allow: ['findOneAndUpdate'] });

export const Refund = mongoose.model('Refund', schema);
