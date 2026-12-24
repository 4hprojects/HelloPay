import express from 'express';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { requirePermission, requireRecentAuthFor } from '../../middleware/auth.js';
import { confirmCode } from '../auth/auth.service.js';
import { actorOf } from '../projects/project.admin.js';
import { BEAT_LIMIT_MS } from './checks.js';
import { releaseHold } from './hold.js';
import { Alert, OperationRecord, SystemState, WorkerHeartbeat, WORKERS } from './monitor.model.js';
import { runMonitor } from './monitor.service.js';

const scope = { environment: config.environment };
const RANK = { critical: 0, warning: 1, info: 2 };

export async function openAlerts() {
  const alerts = await Alert.find({ ...scope, closedAt: null }).lean();
  return alerts.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.openedAt - b.openedAt);
}

export function createHealthRouter() {
  const router = express.Router();
  router.use(requirePermission('health.read'));

  const render = async (res, error = null, values = {}) => {
    const now = Date.now();
    const last = (kind) => OperationRecord.findOne({ ...scope, kind }).sort({ createdAt: -1 }).lean();
    const [alerts, closed, beats, state, backup, offsite, restoreTest, integrity] = await Promise.all([
      openAlerts(),
      Alert.find({ ...scope, closedAt: { $ne: null } }).sort({ closedAt: -1 }).limit(20).lean(),
      WorkerHeartbeat.find(scope).sort({ beatAt: -1 }).lean(),
      SystemState.findById(config.environment).lean(),
      last('backup'), last('offsite'), last('restore_test'), last('integrity'),
    ]);
    const workers = Object.entries(WORKERS).map(([kind, name]) => {
      const running = beats.filter((beat) => beat.kind === kind && now - beat.beatAt < BEAT_LIMIT_MS);
      return { name, running: running.length, memoryMb: running.reduce((sum, beat) => sum + beat.memoryMb, 0), lastBeat: beats.find((beat) => beat.kind === kind)?.beatAt ?? null };
    });
    res.status(error?.status ?? 200).render('admin/health', {
      title: 'System health', alerts, closed, workers, backup, offsite, offsiteOn: config.offsiteBackups, restoreTest, integrity, values,
      hold: state?.outboundHold ?? null,
      lastRunAt: state?.lastRunAt ?? null,
      monitorLate: !(now - state?.lastRunAt < 3 * 60_000),
      error: error?.message ?? null,
    });
  };

  router.get('/', (_req, res) => render(res));

  router.post('/check', async (_req, res) => {
    await runMonitor(new Date(), { force: true });
    res.redirect(303, '/admin/health');
  });

  router.post('/release', requirePermission('health.manage'), requireRecentAuthFor(() => '/admin/health'), async (req, res) => {
    try {
      await releaseHold({ reason: req.body.reason, codeConfirmed: await confirmCode(req) }, actorOf(req));
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      await render(res, error, req.body);
      return;
    }
    await runMonitor(new Date(), { force: true });
    res.redirect(303, '/admin/health');
  });

  return router;
}
