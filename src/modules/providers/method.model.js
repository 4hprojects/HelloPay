import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { CURRENCIES } from '../payments/payment.model.js';

export const PROVIDERS = Object.freeze(['maribank', 'cimb', 'paypal']);

const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    provider: { type: String, enum: PROVIDERS, required: true, immutable: true },
    currency: { type: String, enum: CURRENCIES, required: true, immutable: true },
    displayName: { type: String, required: true, trim: true, maxlength: 60 },
    payeeName: { type: String, required: true, trim: true, maxlength: 120 },
    maskedAccount: { type: String, default: null, match: /^[*•\s]*\d{2,4}$/ },
    minMinor: { type: Number, default: 100, min: 1, validate: Number.isSafeInteger },
    maxMinor: { type: Number, default: 25_000_000, min: 1, validate: Number.isSafeInteger },
    enabled: { type: Boolean, default: false },
    projectIds: { type: [mongoose.ObjectId], default: [] },
    // Only the sample QR exists in the sandbox. Real QR codes need the live release approval (HP-13).
    qrMode: { type: String, enum: ['sample'], default: 'sample', immutable: true },
    version: { type: Number, default: 1 },
  },
  { collection: 'payment_methods', timestamps: true, versionKey: false },
);
schema.index({ environment: 1, provider: 1, currency: 1 }, { unique: true });

export const PaymentMethod = mongoose.model('PaymentMethod', schema);
