import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';
import { STATES } from './states.js';

export const CURRENCIES = Object.freeze(['PHP', 'USD']);
const integer = { validator: Number.isSafeInteger, message: 'Must be a whole number of minor units' };

const paymentSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    publicId: { type: String, required: true, immutable: true },
    projectId: { type: mongoose.ObjectId, required: true, immutable: true },
    orderId: { type: String, required: true, immutable: true },
    description: { type: String, required: true, immutable: true },
    amountMinor: { type: Number, required: true, min: 1, validate: integer, immutable: true },
    currency: { type: String, enum: CURRENCIES, required: true, immutable: true },
    customer: {
      id: { type: String, required: true, immutable: true },
      email: { type: String, required: true, immutable: true },
    },
    returnUrl: { type: String, required: true, immutable: true },
    idempotencyKey: { type: String, required: true, immutable: true },
    requestHash: { type: String, required: true, immutable: true },
    tokenHash: { type: String, required: true, immutable: true },
    tokenSealed: { type: String, required: true, immutable: true }, // encrypted, so a retry returns the same link
    state: { type: String, enum: STATES, required: true },
    version: { type: Number, required: true, min: 1 },
    // True while this payment blocks another checkout for the same order.
    holdsOrder: { type: Boolean, required: true },
    methodId: { type: mongoose.ObjectId, default: null },
    qrShownAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    proofAttempts: { type: Number, default: 0 },
    customerMessage: { type: String, default: null, maxlength: 500 },
    verifiedAt: { type: Date, default: null },
  },
  { collection: 'payments', timestamps: true, versionKey: false },
);
paymentSchema.index({ projectId: 1, idempotencyKey: 1 }, { unique: true });
paymentSchema.index({ projectId: 1, orderId: 1 }, { unique: true, partialFilterExpression: { holdsOrder: true } });
paymentSchema.index({ publicId: 1 }, { unique: true });
paymentSchema.index({ tokenHash: 1 }, { unique: true });
paymentSchema.index({ environment: 1, state: 1, expiresAt: 1 });
paymentSchema.index({ environment: 1, projectId: 1, createdAt: -1 });
paymentSchema.index({ environment: 1, orderId: 1 }); // staff search
paymentSchema.index({ environment: 1, 'customer.email': 1 });

const eventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true },
    paymentId: { type: mongoose.ObjectId, required: true },
    projectId: { type: mongoose.ObjectId, required: true },
    sequence: { type: Number, required: true },
    fromState: { type: String, default: null },
    toState: { type: String, required: true },
    actorType: { type: String, required: true },
    actorId: { type: String, default: null },
    reason: { type: String, default: null },
  },
  { collection: 'payment_events', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
eventSchema.index({ eventId: 1 }, { unique: true });
eventSchema.index({ paymentId: 1, sequence: 1 }, { unique: true });
eventSchema.plugin(appendOnly);

export const Payment = mongoose.model('Payment', paymentSchema);
export const PaymentEvent = mongoose.model('PaymentEvent', eventSchema);
