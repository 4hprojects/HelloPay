import express from 'express';
import { config } from '../../config/index.js';
import { requirePermission } from '../../middleware/auth.js';
import { Project } from '../projects/project.model.js';
import { actorOf } from '../projects/project.admin.js';
import { WebhookDelivery } from './webhook.model.js';
import { resendDelivery, resendFailed, webhookHealth } from './webhook.service.js';

const PAGE = 50;

export function createWebhookAdminRouter() {
  const router = express.Router();
  router.use(requirePermission('webhooks.manage'));

  router.get('/', async (_req, res) => {
    const list = (states) => WebhookDelivery.find({ environment: config.environment, state: { $in: states } }).sort({ _id: -1 }).limit(PAGE).lean();
    const [failed, others, projects, health] = await Promise.all([
      list(['failed']),
      list(['queued', 'running', 'sent']),
      Project.find({ environment: config.environment }, { name: 1 }).lean(),
      webhookHealth(),
    ]);
    const names = new Map(projects.map((project) => [String(project._id), project.name]));
    const rows = [...failed, ...others].map((delivery) => ({ ...delivery, projectName: names.get(String(delivery.projectId)) ?? 'Unknown' }));
    res.render('admin/updates', { title: 'Project updates', rows, health, page: PAGE });
  });

  router.post('/resend-failed', async (req, res) => {
    await resendFailed(actorOf(req));
    res.redirect(303, '/admin/updates');
  });

  router.post('/:id/resend', async (req, res) => {
    await resendDelivery(req.params.id, actorOf(req));
    res.redirect(303, '/admin/updates');
  });

  return router;
}
