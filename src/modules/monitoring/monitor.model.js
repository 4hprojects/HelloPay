import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { appendOnly } from '../../lib/database.js';

export const WORKERS = Object.freeze({ receipts: 'Receipt worker', notifier: 'Notification worker' });
export const SEVERITIES = Object.freeze(['info', 'warning', 'critical']);

// Disposable: a worker that stopped beating is removed after a day.
const heartbeatSchema = new mongoose.Schema(
  { _id: String, environment: String, kind: { type: String, enum: Object.keys(WORKERS), required: true }, startedAt: Date, beatAt: { type: Date, required: true }, memoryMb: Number },
  { collection: 'worker_heartbeats', versionKey: false },
);
heartbeatSchema.index({ beatAt: 1 }, { expireAfterSeconds: 86_400 });

const stateSchema = new mongoose.Schema(
  {
    _id: String, // the environment
    nextRunAt: { type: Date, default: null },
    lastRunAt: { type: Date, default: null },
    // Set on a restored copy: no update or email leaves it until a person releases it.
    outboundHold: { type: new mongoose.Schema({ since: Date, reason: String }, { _id: false }), default: null },
  },
  { collection: 'system_state', versionKey: false },
);

const alertSchema = new mongoose.Schema(
  {
    environment: { type: String, default: config.environment, immutable: true },
    key: { type: String, required: true, immutable: true },
    severity: { type: String, enum: SEVERITIES, required: true },
    level: { type: Number, required: true }, // staff are told again only when this goes up
    title: { type: String, required: true },
    detail: { type: String, default: '' },
    link: { type: String, default: null },
    openedAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    closedAt: { type: Date, default: null },
  },
  { collection: 'alerts', versionKey: false },
);
alertSchema.index({ environment: 1, key: 1 }, { name: 'one_open_per_key', unique: true, partialFilterExpression: { closedAt: null } });
alertSchema.index({ environment: 1, closedAt: -1 });

export const OPERATIONS = Object.freeze(['backup', 'offsite', 'restore_test', 'integrity']);
const operationSchema = new mongoose.Schema(
  { environment: { type: String, default: config.environment }, kind: { type: String, enum: OPERATIONS, required: true }, ok: { type: Boolean, required: true }, unfinished: { type: Boolean }, detail: { type: String, default: '' } },
  { collection: 'operation_records', timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
operationSchema.index({ environment: 1, kind: 1, createdAt: -1 });
operationSchema.plugin(appendOnly);

export const WorkerHeartbeat = mongoose.model('WorkerHeartbeat', heartbeatSchema);
export const SystemState = mongoose.model('SystemState', stateSchema);
export const Alert = mongoose.model('Alert', alertSchema);
export const OperationRecord = mongoose.model('OperationRecord', operationSchema);
