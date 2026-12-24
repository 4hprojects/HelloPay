import mongoose from 'mongoose';
import { config } from '../../config/index.js';

// Where to send payment updates. Secrets are encrypted: they are needed again for every signature.
const webhookSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    secretSealed: { type: String, required: true },
    previousSealed: { type: String, default: null },
    previousValidUntil: { type: Date, default: null },
  },
  { _id: false },
);

const projectSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    slug: { type: String, required: true, match: /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, immutable: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    supportEmail: { type: String, trim: true, lowercase: true, maxlength: 254, default: null },
    allowedReturnOrigins: { type: [String], default: [] },
    webhook: { type: webhookSchema, default: null },
    // Kill switch: stops new checkouts. Existing payments can still be read and paid proof still accepted.
    enabled: { type: Boolean, default: true },
  },
  { collection: 'projects', timestamps: true, optimisticConcurrency: true },
);
projectSchema.index({ environment: 1, slug: 1 }, { unique: true });

export const API_SCOPES = Object.freeze(['payments:create', 'payments:read', 'payments:cancel']);

const credentialSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    projectId: { type: mongoose.ObjectId, required: true, immutable: true },
    label: { type: String, required: true, trim: true, maxlength: 60 },
    prefix: { type: String, required: true, immutable: true },
    secretHash: { type: String, required: true, immutable: true },
    scopes: { type: [{ type: String, enum: API_SCOPES }], required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { collection: 'api_credentials', timestamps: true },
);
credentialSchema.index({ prefix: 1 }, { unique: true });
credentialSchema.index({ projectId: 1, createdAt: -1 });

export const Project = mongoose.model('Project', projectSchema);
export const ApiCredential = mongoose.model('ApiCredential', credentialSchema);
