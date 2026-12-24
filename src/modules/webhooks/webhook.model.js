import mongoose from 'mongoose';
import { config } from '../../config/index.js';

export const DELIVERY_STATES = Object.freeze(['queued', 'running', 'sent', 'failed']);

// One row per event. It is stored in the same transaction as the payment change it describes.
const deliverySchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    eventId: { type: String, required: true, immutable: true },
    type: { type: String, required: true, immutable: true },
    projectId: { type: mongoose.ObjectId, required: true, immutable: true },
    paymentId: { type: mongoose.ObjectId, required: true, immutable: true },
    publicId: { type: String, required: true, immutable: true },
    body: { type: String, required: true, immutable: true }, // the exact text that is signed and sent
    state: { type: String, enum: DELIVERY_STATES, default: 'queued' },
    attempts: { type: Number, default: 0 },
    // Queued: when to try next. Running: when another worker may take over.
    dueAt: { type: Date, default: Date.now },
    lease: { type: String, default: null },
    lastAttemptAt: { type: Date, default: null },
    errorCode: { type: String, default: null },
    sentAt: { type: Date, default: null },
  },
  { collection: 'webhook_deliveries', timestamps: true, versionKey: false },
);
deliverySchema.index({ eventId: 1 }, { unique: true });
deliverySchema.index({ environment: 1, state: 1, dueAt: 1 });
deliverySchema.index({ paymentId: 1 });
export const WebhookDelivery = mongoose.model('WebhookDelivery', deliverySchema);
