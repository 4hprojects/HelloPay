import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

const part = (fields) => [new mongoose.Schema(fields, { _id: false })];
const minor = { type: Number, required: true, validate: Number.isSafeInteger };

/** The totals of one finished month as they were when a person closed it. Closing again adds a revision. */
const schema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment },
    month: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    revision: { type: Number, required: true, min: 1 },
    closedBy: { type: String, required: true },
    note: { type: String, maxlength: 500, default: null },
    sales: part({ projectId: mongoose.ObjectId, project: String, bank: String, currency: String, count: Number, verifiedMinor: minor, refundedMinor: minor }),
    banks: part({ bank: String, currency: String, inCount: Number, inMinor: minor, outCount: Number, outMinor: minor, checkedThrough: Date }),
    unexplainedCount: { type: Number, required: true },
    unexplainedMinor: minor,
  },
  { collection: 'month_closings', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
schema.index({ environment: 1, month: 1, revision: 1 }, { unique: true });
schema.plugin(appendOnly);

export const MonthClosing = mongoose.model('MonthClosing', schema);
