import express from 'express';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { requirePermission } from '../../middleware/auth.js';
import { can, projectFilter } from '../auth/roles.js';
import { readDays } from '../capacity/period.js';
import { Project } from '../projects/project.model.js';
import { PaymentMethod } from '../providers/method.model.js';
import { Payment } from './payment.model.js';
import { STATES } from './states.js';

const PAGE_SIZE = 25;
const READ = ['payments.read', 'payments.read_masked'];

/** One search box: a payment ID, an order ID, or a whole email address. Never a part, so nobody can browse customers. */
function searchFor(text, user) {
  if (!text) {
    return {};
  }
  if (text.includes('@')) {
    // Only for people who may read payments in full, and only in the projects where they may.
    return can(user, 'payments.read') ? { 'customer.email': text.toLowerCase(), ...projectFilter(user, 'payments.read') } : { _id: null };
  }
  return { $or: [{ publicId: text }, { orderId: text }] };
}

export function createPaymentAdminRouter() {
  const router = express.Router();

  // The list only. One payment, with its proofs and decisions, is in modules/review.
  router.get('/', requirePermission(...READ), async (req, res) => {
    const state = STATES.includes(req.query.status) ? req.query.status : '';
    const before = mongoose.isValidObjectId(req.query.before) ? req.query.before : null;
    const allowed = projectFilter(req.user, READ);
    const own = await Project.find({ environment: config.environment, ...(allowed.projectId ? { _id: allowed.projectId } : {}) }).select('name').sort({ name: 1 }).lean();
    const project = own.some((item) => String(item._id) === req.query.project) ? req.query.project : '';
    const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 254) : '';
    const { error, match, from, to } = readDays(req.query);
    const payments = error ? [] : await Payment.find({
      environment: config.environment,
      $and: [allowed, searchFor(search, req.user), match],
      ...(project ? { projectId: project } : {}),
      ...(state ? { state } : {}),
      ...(before ? { _id: { $lt: before } } : {}),
    })
      .sort({ _id: -1 })
      .limit(PAGE_SIZE + 1)
      .select('publicId projectId orderId customer.email amountMinor currency state methodId createdAt')
      .lean();
    const page = payments.slice(0, PAGE_SIZE);
    const methods = await PaymentMethod.find({ environment: config.environment }).select('displayName').lean();
    const nameOf = (list, id, field) => list.find((item) => item._id.equals(id))?.[field];
    res.status(error ? 422 : 200).render('admin/payments', {
      title: 'Payments',
      state,
      states: STATES,
      error,
      filters: { q: search, project, from, to },
      projects: own,
      byEmail: can(req.user, 'payments.read'),
      next: payments.length > PAGE_SIZE ? new URLSearchParams({ q: search, status: state, project, from, to, before: String(page.at(-1)._id) }).toString() : null,
      payments: page.map((payment) => ({
        ...payment,
        projectName: nameOf(own, payment.projectId, 'name'),
        methodName: nameOf(methods, payment.methodId, 'displayName'),
      })),
    });
  });

  return router;
}
