import express from 'express';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { requirePermission, requireRecentAuthFor } from '../../middleware/auth.js';
import { Project } from '../projects/project.model.js';
import { actorOf } from '../projects/project.admin.js';
import { confirmCode } from './auth.service.js';
import { PROJECT_SCOPED_ROLES, ROLE_LABELS } from './roles.js';
import { addRole, addStaff, disableStaff, enableStaff, findStaff, removeRole, resetSignIn, signOutEverywhere } from './staff.service.js';
import { User } from './user.model.js';

export function createStaffRouter() {
  const router = express.Router();
  router.use(requirePermission('users.manage'));
  const fresh = requireRecentAuthFor((req) => (/^[0-9a-f]{24}$/.test(req.params.id ?? '') ? `/admin/staff/${req.params.id}` : '/admin/staff'));

  const shared = async () => ({
    projects: await Project.find({ environment: config.environment }).sort({ name: 1 }).select('name').lean(),
    labels: ROLE_LABELS,
    scoped: PROJECT_SCOPED_ROLES,
  });

  const renderList = async (res, { error = null, values = {}, issued = null } = {}) => {
    const people = await User.find({ environment: config.environment }).sort({ disabledAt: 1, name: 1 }).lean();
    res.status(error?.status ?? 200).render('admin/staff', { title: 'Staff', people, values, issued, error: error?.message ?? null, ...(await shared()) });
  };

  const renderPerson = async (req, res, { error = null, issued = null } = {}) => {
    const person = await findStaff(req.params.id);
    res.status(error?.status ?? 200).render('admin/staff-person', { title: person.name, person, issued, self: person._id.equals(req.user._id), error: error?.message ?? null, ...(await shared()) });
  };

  const input = (req) => ({ role: req.body.role, projectId: req.body.projectId, reason: req.body.reason, confirm: () => confirmCode(req) });

  router.get('/', fresh, async (_req, res) => renderList(res));

  router.post('/', fresh, async (req, res) => {
    try {
      const issued = await addStaff({ ...input(req), email: req.body.email, name: req.body.name }, actorOf(req));
      await renderList(res, { issued });
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      await renderList(res, { error, values: req.body });
    }
  });

  router.get('/:id', fresh, renderPerson);

  const act = (work) => async (req, res) => {
    let issued;
    try {
      issued = await work(req.params.id, input(req), actorOf(req));
    } catch (error) {
      if (!(error instanceof AppError) || error.status === 404) {
        throw error;
      }
      await renderPerson(req, res, { error });
      return;
    }
    if (issued?.password) {
      await renderPerson(req, res, { issued });
      return;
    }
    res.redirect(303, `/admin/staff/${req.params.id}`);
  };

  router.post('/:id/roles', fresh, act(addRole));
  router.post('/:id/roles/remove', fresh, act(removeRole));
  router.post('/:id/disable', fresh, act(disableStaff));
  router.post('/:id/enable', fresh, act(enableStaff));
  router.post('/:id/sign-out', fresh, act(signOutEverywhere));
  router.post('/:id/reset', fresh, act(resetSignIn));

  return router;
}
