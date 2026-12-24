import express from 'express';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { requirePermission } from '../../middleware/auth.js';
import { projectFilter } from '../auth/roles.js';
import { Project } from '../projects/project.model.js';
import { PaymentMethod } from '../providers/method.model.js';
import { Payment } from './payment.model.js';
import { STATES } from './states.js';

const PAGE_SIZE = 25;
const READ = ['payments.read', 'payments.read_masked'];

export function createPaymentAdminRouter() {
  const router = express.Router();

  // Read-only list. Review and decisions arrive with the actual-funds ledger in HP-07.
  router.get('/', requirePermission(...READ), async (req, res) => {
    const state = STATES.includes(req.query.status) ? req.query.status : '';
    const before = mongoose.isValidObjectId(req.query.before) ? req.query.before : null;
    const payments = await Payment.find({
      environment: config.environment,
      ...projectFilter(req.user, READ),
      ...(state ? { state } : {}),
      ...(before ? { _id: { $lt: before } } : {}),
    })
      .sort({ _id: -1 })
      .limit(PAGE_SIZE + 1)
      .select('publicId projectId orderId customer.email amountMinor currency state methodId createdAt')
      .lean();
    const page = payments.slice(0, PAGE_SIZE);
    const [projects, methods] = await Promise.all([
      Project.find({ _id: { $in: page.map((payment) => payment.projectId) } }).select('name').lean(),
      PaymentMethod.find().select('displayName').lean(),
    ]);
    const nameOf = (list, id, field) => list.find((item) => item._id.equals(id))?.[field];
    res.render('admin/payments', {
      title: 'Payments',
      state,
      states: STATES,
      next: payments.length > PAGE_SIZE ? String(page.at(-1)._id) : null,
      payments: page.map((payment) => ({
        ...payment,
        projectName: nameOf(projects, payment.projectId, 'name'),
        methodName: nameOf(methods, payment.methodId, 'displayName'),
      })),
    });
  });

  return router;
}
