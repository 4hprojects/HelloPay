import express from 'express';
import { AppError, notFound } from '../../lib/errors.js';
import { requirePermission, requireRecentAuth } from '../../middleware/auth.js';
import { writeAudit } from '../audit/audit.js';
import { CURRENCIES } from '../payments/payment.model.js';
import { STATES } from '../payments/states.js';
import { actorOf } from '../projects/project.admin.js';
import { PROVIDERS } from '../providers/method.model.js';
import { ADAPTERS } from '../providers/providers.js';
import { buildCsv, buildReport, EXPORTS, readFilters } from './report.service.js';

export function createReportRouter() {
  const router = express.Router();
  router.use(requirePermission('reports.read'));

  router.get('/', async (req, res) => {
    let error = null;
    const filters = await readFilters(req.query, req.user).catch((failure) => {
      if (!(failure instanceof AppError) || failure.status !== 422) {
        throw failure;
      }
      error = failure;
      return readFilters({}, req.user);
    });
    const { from, to, project, provider, currency, status } = filters;
    res.status(error?.status ?? 200).render('admin/reports', {
      title: 'Reports', filters, report: await buildReport(filters), error: error?.message ?? null,
      query: new URLSearchParams({ from, to, project, provider, currency, status }).toString(),
      providers: PROVIDERS.map((id) => [id, ADAPTERS[id].name]), currencies: CURRENCIES, states: STATES,
    });
  });

  router.get('/:kind.csv', requireRecentAuth, async (req, res) => {
    const { kind } = req.params;
    if (!Object.hasOwn(EXPORTS, kind)) {
      throw notFound();
    }
    const filters = await readFilters(req.query, req.user);
    const { count, text } = await buildCsv(kind, filters);
    const { from, to, project, provider, currency, status } = filters;
    await writeAudit({ ...actorOf(req), action: 'report.export', entityType: 'report', entityId: kind, projectId: project || null, after: { from, to, provider, currency, status, rows: count } });
    res.attachment(`hellopay-${kind}-${from}-to-${to}.csv`).type('text/csv; charset=utf-8').send(text);
  });

  return router;
}
