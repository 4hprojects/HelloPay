import express from 'express';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { AppError, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { requirePermission } from '../../middleware/auth.js';
import { writeAudit } from '../audit/audit.js';
import { can, projectFilter } from '../auth/roles.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { readEvidence } from '../evidence/storage.js';
import { OcrJob, OcrResult } from '../ocr/ocr.model.js';
import { linesOf, openContent } from '../ocr/ocr.service.js';
import { checkProof } from '../validation/validation.service.js';
import { Project } from '../projects/project.model.js';
import { PaymentMethod } from '../providers/method.model.js';
import { Payment } from './payment.model.js';
import { STATES } from './states.js';

const PAGE_SIZE = 25;
const READ = ['payments.read', 'payments.read_masked'];

async function findPayment(req) {
  const payment = await Payment.findOne({
    environment: config.environment,
    publicId: String(req.params.id),
    ...projectFilter(req.user, READ),
  }).lean();
  if (!payment) {
    throw notFound('That payment does not exist.');
  }
  return payment;
}

/** Record who saw a customer's receipt or its text. */
const auditView = (req, payment, detail) =>
  writeAudit({
    actorType: 'user',
    actorId: String(req.user._id),
    action: 'proof.viewed',
    entityType: 'payment',
    entityId: payment.publicId,
    projectId: payment.projectId,
    after: detail,
    correlationId: req.correlationId,
  });

function describeReading(job, result) {
  if (result) {
    return result.readable ? 'Finished' : 'Finished, but too unclear to rely on';
  }
  if (job?.state === 'failed') {
    return `Failed (${job.errorCode}). Read the image yourself.`;
  }
  return 'Waiting for the receipt worker';
}

async function loadProofs(payment) {
  const proofs = await ProofAttempt.find({ paymentId: payment._id }).sort({ attempt: -1 }).lean();
  const ids = proofs.map((proof) => proof._id);
  const [jobs, results] = await Promise.all([
    OcrJob.find({ proofId: { $in: ids } }).lean(),
    OcrResult.find({ paymentId: payment._id }).sort({ _id: -1 }).lean(),
  ]);
  return Promise.all(
    proofs.map(async (proof) => {
      const result = results.find((item) => item.proofId.equals(proof._id));
      const job = jobs.find((item) => item.proofId.equals(proof._id));
      const finished = ['done', 'failed'].includes(job?.state);
      return {
        ...proof,
        reading: describeReading(job, result),
        lines: result ? openContent(result).lines : null,
        // Checked again on every view: a later payment or bank entry can change the answer.
        check: finished ? await checkProof({ payment, proof, lines: linesOf(result) }) : null,
      };
    }),
  );
}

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

  router.get('/:id', requirePermission(...READ), async (req, res) => {
    const payment = await findPayment(req);
    const [project, method, proofs] = await Promise.all([
      Project.findById(payment.projectId).select('name').lean(),
      PaymentMethod.findById(payment.methodId).select('displayName').lean(),
      can(req.user, 'proofs.read') ? loadProofs(payment) : null,
    ]);
    if (proofs?.length) {
      await auditView(req, payment, { part: 'text' });
    }
    res.render('admin/payment', {
      title: payment.publicId,
      base: `/admin/payments/${payment.publicId}`,
      payment,
      projectName: project?.name,
      methodName: method?.displayName,
      proofs,
    });
  });

  router.get('/:id/proofs/:attempt/image', requirePermission('proofs.read'), async (req, res) => {
    const payment = await findPayment(req);
    const attempt = Number(req.params.attempt);
    const proof = Number.isInteger(attempt) ? await ProofAttempt.findOne({ paymentId: payment._id, attempt }) : null;
    if (!proof) {
      throw notFound();
    }
    let image;
    try {
      image = await readEvidence(proof);
    } catch (error) {
      logger.error('evidence unreadable', { proofId: String(proof._id), errorCode: error.code });
      throw new AppError(500, 'EVIDENCE_UNREADABLE', 'This image is missing or damaged. Do not decide this payment from it.');
    }
    await auditView(req, payment, { part: 'image', attempt });
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
    res.type(proof.mime).send(image);
  });

  return router;
}
