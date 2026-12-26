import express from 'express';
import { config } from '../../config/index.js';
import { requirePermission, requireRecentAuth } from '../../middleware/auth.js';
import { AppError } from '../../lib/errors.js';
import { API_SCOPES, ApiCredential, Project } from './project.model.js';
import { configureWebhook, rotateSecret } from '../webhooks/webhook.service.js';
import { createProject, findProject, issueCredential, revokeCredential, updateProject } from './project.service.js';

export const actorOf = (req) => ({
  actorType: 'user',
  actorId: String(req.user._id),
  correlationId: req.correlationId,
});

export function createProjectAdminRouter() {
  const router = express.Router();
  router.use(requirePermission('projects.manage'));

  const renderNew = (res, values, error) =>
    res.status(error ? error.status : 200).render('admin/project-new', {
      title: 'New project',
      values,
      error: error?.message ?? null,
    });

  const renderProject = async (res, project, { error = null, issuedKey = null, issuedSecret = null, values = null, webhookUrl = null } = {}) => {
    const credentials = await ApiCredential.find({ projectId: project._id }).sort({ _id: -1 }).lean();
    res.status(error ? error.status : 200).render('admin/project', {
      title: project.name,
      project,
      credentials,
      scopes: API_SCOPES,
      issuedKey,
      issuedSecret,
      webhookUrl: webhookUrl ?? project.webhook?.url ?? '',
      error: error?.message ?? null,
      values: values ?? {
        name: project.name,
        supportEmail: project.supportEmail,
        origins: project.allowedReturnOrigins.join('\n'),
        enabled: project.enabled,
      },
    });
  };

  // Show expected input problems on the form instead of a separate error page.
  const showProblems = async (work, onProblem) => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof AppError) || error.status === 404) {
        throw error;
      }
      await onProblem(error);
    }
  };

  router.get('/', async (_req, res) => {
    const projects = await Project.find({ environment: config.environment }).sort({ name: 1 }).lean();
    res.render('admin/projects', { title: 'Projects', projects });
  });

  router.get('/new', requireRecentAuth, (_req, res) => {
    renderNew(res, {}, null);
  });

  router.post('/', requireRecentAuth, async (req, res) => {
    await showProblems(
      async () => {
        const project = await createProject(req.body, actorOf(req));
        res.redirect(303, `/admin/projects/${project._id}`);
      },
      (error) => renderNew(res, req.body, error),
    );
  });

  router.get('/:id', requireRecentAuth, async (req, res) => {
    await renderProject(res, await findProject(req.params.id));
  });

  router.post('/:id', requireRecentAuth, async (req, res) => {
    const project = await findProject(req.params.id);
    await showProblems(
      async () => {
        await updateProject(project._id, req.body, actorOf(req));
        res.redirect(303, `/admin/projects/${project._id}`);
      },
      (error) => renderProject(res, project, { error, values: { ...req.body, enabled: req.body.enabled === 'on' } }),
    );
  });

  router.post('/:id/webhook', requireRecentAuth, async (req, res) => {
    const project = await findProject(req.params.id);
    await showProblems(
      async () => {
        const issuedSecret = await configureWebhook(project._id, req.body, actorOf(req));
        if (!issuedSecret) {
          res.redirect(303, `/admin/projects/${project._id}`);
          return;
        }
        await renderProject(res, await findProject(project._id), { issuedSecret });
      },
      (error) => renderProject(res, project, { error, webhookUrl: String(req.body.url ?? '') }),
    );
  });

  router.post('/:id/webhook/secret', requireRecentAuth, async (req, res) => {
    const project = await findProject(req.params.id);
    await showProblems(
      async () => {
        const issuedSecret = await rotateSecret(project._id, req.body, actorOf(req));
        await renderProject(res, await findProject(project._id), { issuedSecret });
      },
      (error) => renderProject(res, project, { error }),
    );
  });

  router.post('/:id/keys', requireRecentAuth, async (req, res) => {
    const project = await findProject(req.params.id);
    await showProblems(
      async () => {
        const { key } = await issueCredential(project, req.body, actorOf(req));
        await renderProject(res, project, { issuedKey: key });
      },
      (error) => renderProject(res, project, { error }),
    );
  });

  router.post('/:id/keys/:keyId/revoke', requireRecentAuth, async (req, res) => {
    const project = await findProject(req.params.id);
    await revokeCredential(project, req.params.keyId, actorOf(req));
    res.redirect(303, `/admin/projects/${project._id}`);
  });

  return router;
}
