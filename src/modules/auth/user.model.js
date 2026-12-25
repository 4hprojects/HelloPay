import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { PROJECT_SCOPED_ROLES, ROLE_PERMISSIONS } from './roles.js';

const roleSchema = new mongoose.Schema(
  {
    role: { type: String, enum: Object.keys(ROLE_PERMISSIONS), required: true },
    projectId: {
      type: mongoose.ObjectId,
      default: null,
      validate: {
        validator(value) {
          return PROJECT_SCOPED_ROLES.includes(this.role) === Boolean(value);
        },
        message: 'Project roles need a project; global roles must not have one',
      },
    },
  },
  { _id: false },
);

const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    passwordHash: { type: String, required: true },
    roles: { type: [roleSchema], default: [] },
    mfa: {
      secret: { type: String, default: null }, // encrypted
      enabledAt: { type: Date, default: null },
      lastStep: { type: Number, default: 0 }, // blocks reuse of an accepted code
      recoveryHashes: { type: [String], default: [] },
    },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    disabledAt: { type: Date, default: null },
    mustChangePassword: { type: Boolean, default: false }, // another person has seen the password
    sessionVersion: { type: Number, default: 1 }, // increase to sign out everywhere
  },
  { collection: 'users', timestamps: true, optimisticConcurrency: true },
);
schema.index({ environment: 1, email: 1 }, { unique: true });

export const User = mongoose.model('User', schema);
