import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

export const POLICY_CAP_MINOR = 25_000_000; // PHP 250,000 per bank per month: an internal policy, not bank permission
export const DEFAULT_BUFFER_MINOR = 1_000_000; // PHP 10,000, approved by the owner on 24 December 2026
export const MAX_STALE_HOURS = 24; // approved by the owner on 24 December 2026

const environment = { type: String, default: config.environment, immutable: true };
const minor = (extra = {}) => ({ type: Number, min: 0, validate: Number.isSafeInteger, ...extra });
const id = (extra = {}) => ({ type: mongoose.ObjectId, required: true, ...extra });

const accountSchema = new mongoose.Schema(
  {
    environment,
    provider: { type: String, required: true, immutable: true },
    currency: { type: String, default: 'PHP', immutable: true },
    capMinor: minor({ default: POLICY_CAP_MINOR, max: POLICY_CAP_MINOR }),
    bufferMinor: minor({ default: DEFAULT_BUFFER_MINOR }),
    staleHours: { type: Number, default: MAX_STALE_HOURS, min: 1, max: MAX_STALE_HOURS },
    paused: { type: Boolean, default: false },
    // Every incoming credit up to this moment is recorded. Null means never reconciled.
    reconciledThrough: { type: Date, default: null },
    // Set when a recorded credit is removed: closed until the bank's own total agrees again.
    needsCheck: { type: Boolean, default: false },
    version: { type: Number, default: 1 },
  },
  { collection: 'receiving_accounts', timestamps: true, versionKey: false },
);
accountSchema.index({ environment: 1, provider: 1, currency: 1 }, { unique: true });

const periodSchema = new mongoose.Schema(
  {
    accountId: id({ immutable: true }),
    periodKey: { type: String, required: true, immutable: true },
    grossMinor: minor({ default: 0 }), // actual incoming credits; only removing a mistyped entry lowers it
    outgoingMinor: minor({ default: 0 }), // refunds and withdrawals, for information only
    pendingMinor: minor({ default: 0 }), // proof sent, credit not matched yet
    reservedMinor: minor({ default: 0 }), // QR shown, no proof yet
    closed: { type: Boolean, default: false }, // open amounts moved to a later month
    version: { type: Number, default: 1 },
  },
  { collection: 'bank_usage_periods', timestamps: true, versionKey: false },
);
periodSchema.index({ accountId: 1, periodKey: 1 }, { unique: true });

/**
 * active:   the QR the customer sees now
 * held:     a QR shown earlier; the customer switched bank but could still pay it
 * pending:  proof sent, waiting for the actual credit
 * matched:  replaced by an actual credit
 * released: reconciliation showed that no money arrived
 */
export const OPEN_STATES = Object.freeze(['active', 'held', 'pending']);
export const counterOf = (state) => (state === 'pending' ? 'pendingMinor' : 'reservedMinor');

const reservationSchema = new mongoose.Schema(
  {
    paymentId: id({ immutable: true }),
    accountId: id({ immutable: true }),
    periodKey: { type: String, required: true }, // the month whose counter holds this amount
    amountMinor: minor({ required: true, min: 1, immutable: true }),
    state: { type: String, enum: [...OPEN_STATES, 'matched', 'released'], required: true },
    expiresAt: { type: Date, required: true, immutable: true },
    bankTransactionId: { type: mongoose.ObjectId, default: null },
    closedAt: { type: Date, default: null },
  },
  { collection: 'checkout_reservations', timestamps: true, versionKey: false },
);
reservationSchema.index({ paymentId: 1 }, { name: 'one_active_per_payment', unique: true, partialFilterExpression: { state: 'active' } });
reservationSchema.index({ paymentId: 1, accountId: 1 }, { name: 'one_open_per_payment_account', unique: true, partialFilterExpression: { state: { $in: [...OPEN_STATES] } } });
reservationSchema.index({ bankTransactionId: 1 }, { unique: true, partialFilterExpression: { bankTransactionId: { $type: 'objectId' } } });
reservationSchema.index({ accountId: 1, state: 1, expiresAt: 1 });

export const CLASSIFICATIONS = Object.freeze(['checkout', 'external', 'unknown']);

const transactionSchema = new mongoose.Schema(
  {
    accountId: id({ immutable: true }),
    direction: { type: String, enum: ['in', 'out'], required: true, immutable: true },
    amountMinor: minor({ required: true, min: 1, immutable: true }),
    currency: { type: String, required: true, immutable: true },
    receiptAt: { type: Date, required: true, immutable: true },
    periodKey: { type: String, required: true, immutable: true },
    bankReference: { type: String, default: null, immutable: true }, // as the bank shows it
    referenceKey: { type: String, default: null }, // normalized, for duplicate checks; cleared when voided
    note: { type: String, maxlength: 300, default: null, immutable: true },
    source: { type: String, enum: ['manual'], default: 'manual', immutable: true },
    recordedBy: { type: String, required: true, immutable: true },
    // Changes only from "unknown".
    classification: { type: String, enum: CLASSIFICATIONS, required: true },
    // A mistyped entry stays on record, marked as removed, and no longer counts.
    voidedAt: { type: Date, default: null },
    voidedBy: { type: String, default: null },
    voidReason: { type: String, maxlength: 500, default: null },
    version: { type: Number, default: 1 },
  },
  { collection: 'bank_transactions', timestamps: true, versionKey: false },
);
transactionSchema.index({ accountId: 1, direction: 1, referenceKey: 1 }, { unique: true, partialFilterExpression: { referenceKey: { $type: 'string' } } });
transactionSchema.index({ accountId: 1, receiptAt: -1 });
transactionSchema.plugin(appendOnly, { allow: ['findOneAndUpdate'] });

const reconciliationSchema = new mongoose.Schema(
  {
    accountId: id(),
    periodKey: { type: String, required: true },
    coveredThrough: { type: Date, required: true },
    statementGrossMinor: minor({ required: true }),
    releasedCount: { type: Number, required: true },
    releasedMinor: minor({ required: true }),
    actorId: { type: String, required: true },
  },
  { collection: 'bank_reconciliations', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
// Not unique: after a correction the same moment is checked again.
reconciliationSchema.index({ accountId: 1, coveredThrough: 1, createdAt: 1 });
reconciliationSchema.plugin(appendOnly);

export const ReceivingAccount = mongoose.model('ReceivingAccount', accountSchema);
export const BankUsagePeriod = mongoose.model('BankUsagePeriod', periodSchema);
export const CheckoutReservation = mongoose.model('CheckoutReservation', reservationSchema);
export const BankTransaction = mongoose.model('BankTransaction', transactionSchema);
export const BankReconciliation = mongoose.model('BankReconciliation', reconciliationSchema);
