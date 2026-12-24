import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

export const JOB_STATES = Object.freeze(['queued', 'running', 'done', 'failed']);

const jobSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    proofId: { type: mongoose.ObjectId, required: true, immutable: true },
    state: { type: String, enum: JOB_STATES, default: 'queued' },
    attempts: { type: Number, default: 0 },
    // Queued: when to try next. Running: when another worker may take over.
    dueAt: { type: Date, default: Date.now },
    lease: { type: String, default: null },
    errorCode: { type: String, default: null },
  },
  { collection: 'ocr_jobs', timestamps: true, versionKey: false },
);
jobSchema.index({ proofId: 1 }, { unique: true });
jobSchema.index({ environment: 1, state: 1, dueAt: 1 });
export const OcrJob = mongoose.model('OcrJob', jobSchema);

const resultSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment },
    proofId: { type: mongoose.ObjectId, required: true },
    paymentId: { type: mongoose.ObjectId, required: true },
    projectId: { type: mongoose.ObjectId, required: true },
    version: { type: String, required: true }, // engine, language data and image preparation
    readable: { type: Boolean, required: true },
    confidence: { type: Number, required: true }, // how sure OCR is of the letters, never of the payment
    contentSealed: { type: String, required: true }, // encrypted { text, lines } with boxes on the upright original
  },
  { collection: 'ocr_results', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
resultSchema.index({ proofId: 1, version: 1 }, { unique: true });
resultSchema.index({ paymentId: 1 });
resultSchema.plugin(appendOnly);
export const OcrResult = mongoose.model('OcrResult', resultSchema);
