import mongoose from 'mongoose';
import { config } from '../../config/index.js';

export const EMAIL_STATES = Object.freeze(['queued', 'waiting_quota', 'sending', 'accepted', 'delivered', 'bounced', 'failed', 'suppressed']);
export const PURPOSES = Object.freeze(['verified', 'correction', 'rejected', 'refund', 'reversed', 'alert']);

const fixed = (type, extra = {}) => ({ type, required: true, immutable: true, ...extra });

const ofPayment = (type) => ({ type, immutable: true, default: null, required() { return this.purpose !== 'alert'; } });

// One row per payment change and recipient, stored in the same transaction as the change.
const emailSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    eventId: fixed(String),
    purpose: fixed(String, { enum: PURPOSES }),
    templateVersion: fixed(Number),
    paymentId: ofPayment(mongoose.ObjectId),
    projectId: ofPayment(mongoose.ObjectId),
    publicId: ofPayment(String),
    stateVersion: ofPayment(Number),
    alertIds: { type: [mongoose.ObjectId], immutable: true, default: undefined }, // alerts to staff only
    to: fixed(String),
    subject: fixed(String),
    contentSealed: fixed(String), // encrypted: the text holds the customer's private checkout link
    state: { type: String, enum: EMAIL_STATES, default: 'queued' },
    round: { type: Number, default: 1 }, // goes up when it is sent again on purpose, which needs a new idempotency key
    attempts: { type: Number, default: 0 },
    // Waiting: when to try next. Sending: when another worker may take over.
    dueAt: { type: Date, default: Date.now },
    lease: { type: String, default: null },
    lastAttemptAt: { type: Date, default: null },
    // One send out of the account's quota. "held": sent, or perhaps sent. "used": the provider accepted it.
    permit: {
      state: { type: String, enum: ['none', 'held', 'used'], default: 'none' },
      since: { type: Date, default: null },
      usedAt: { type: Date, default: null },
      day: { type: Date, default: null }, // the provider's own reset times name the day and month
      month: { type: Date, default: null },
    },
    providerId: { type: String, default: null },
    errorCode: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    complainedAt: { type: Date, default: null },
  },
  { collection: 'email_outbox', timestamps: true, versionKey: false },
);
emailSchema.index({ eventId: 1, to: 1, purpose: 1 }, { unique: true });
emailSchema.index({ environment: 1, state: 1, dueAt: 1 });
emailSchema.index({ environment: 1, 'permit.state': 1, 'permit.usedAt': 1 });
emailSchema.index({ paymentId: 1 });

const windowSchema = new mongoose.Schema({ used: Number, limit: { type: Number, default: null }, resetsAt: Date }, { _id: false });

// One row per sending account. Every permit is granted while writing to it, so workers cannot pass the limit together.
const usageSchema = new mongoose.Schema(
  {
    _id: String,
    version: { type: Number, default: 0 },
    daily: { type: windowSchema, default: null },
    monthly: { type: windowSchema, default: null },
    takenAt: { type: Date, default: null },
    blockedUntil: { type: Date, default: null },
    blockedReason: { type: String, enum: [null, 'DAILY', 'MONTHLY', 'SETTLING', 'USAGE_UNKNOWN', 'ACCOUNT'], default: null },
  },
  { collection: 'email_usage', timestamps: true, versionKey: false },
);

// Delivery reports that were applied, so a repeated report changes nothing.
const eventSchema = new mongoose.Schema(
  { _id: String, type: { type: String, required: true }, emailId: { type: mongoose.ObjectId, required: true }, reason: { type: String, default: null } },
  { collection: 'email_events', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

export const EmailMessage = mongoose.model('EmailMessage', emailSchema);
export const EmailUsage = mongoose.model('EmailUsage', usageSchema);
export const EmailEvent = mongoose.model('EmailEvent', eventSchema);
