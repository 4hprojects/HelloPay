import express from 'express';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { AppError, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { parseMoney, plainMoney } from '../../lib/money.js';
import { requirePermission, requireRecentAuthFor } from '../../middleware/auth.js';
import { writeAudit } from '../audit/audit.js';
import { confirmCode } from '../auth/auth.service.js';
import { can, projectFilter } from '../auth/roles.js';
import { BankTransaction } from '../capacity/capacity.model.js';
import { EmailMessage } from '../email/email.model.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { readEvidence } from '../evidence/storage.js';
import { OcrJob, OcrResult } from '../ocr/ocr.model.js';
import { linesOf, openContent } from '../ocr/ocr.service.js';
import { TransactionAllocation } from '../payments/allocation.model.js';
import { Payment, PaymentEvent } from '../payments/payment.model.js';
import { actorOf } from '../projects/project.admin.js';
import { Project } from '../projects/project.model.js';
import { PaymentMethod } from '../providers/method.model.js';
import { checkProof } from '../validation/validation.service.js';
import { Refund } from './refund.model.js';
import {
  approvePayment,
  assessPayment,
  cancelRefund,
  closeDispute,
  confirmRefund,
  findCreditsFor,
  findReversalsFor,
  findTransfersFor,
  needsExtraConfirmation,
  openDispute,
  REFUND_STATES,
  rejectPayment,
  REOPEN_STATES,
  reopenPayment,
  requestCorrection,
  requestRefund,
  REVERSAL_STATES,
  reversePayment,
  REVIEW_STATES,
} from './review.service.js';

const READ = ['payments.read', 'payments.read_masked'];
const QUEUE_SIZE = 25;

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


const idOf = (value) => (mongoose.isValidObjectId(value) ? String(value) : null);

/** Payments waiting for a person, oldest first. */
export function createQueueRouter() {
  const router = express.Router();
  router.get('/', requirePermission('proofs.read'), async (_req, res) => {
    const filter = { environment: config.environment, state: { $in: REVIEW_STATES } };
    const [total, payments] = await Promise.all([
      Payment.countDocuments(filter),
      Payment.find(filter).sort({ updatedAt: 1, _id: 1 }).limit(QUEUE_SIZE).lean(),
    ]);
    const projects = await Project.find({ _id: { $in: payments.map((payment) => payment.projectId) } }).select('name').lean();
    const rows = [];
    for (const payment of payments) {
      const [{ risk }, { matched, candidates }] = await Promise.all([assessPayment(payment), findCreditsFor(payment)]);
      rows.push({ payment, risk, money: matched ? 'matched' : candidates.length, projectName: projects.find((project) => project._id.equals(payment.projectId))?.name });
    }
    res.render('admin/review', { title: 'Verification queue', rows, total });
  });
  return router;
}

export function createReviewRouter() {
  const router = express.Router();
  const pageOf = (req) => `/admin/payments/${encodeURIComponent(req.params.id)}`;

  async function renderPayment(req, res, { error = null, form = null } = {}) {
    const payment = await findPayment(req);
    const reviewer = can(req.user, 'proofs.read');
    const [project, method, proofs, events, emails] = await Promise.all([
      Project.findById(payment.projectId).select('name').lean(),
      PaymentMethod.findById(payment.methodId).select('displayName').lean(),
      reviewer ? loadProofs(payment) : null,
      PaymentEvent.find({ paymentId: payment._id }).sort({ sequence: 1 }).lean(),
      can(req.user, 'emails.manage') ? EmailMessage.find({ paymentId: payment._id }).sort({ _id: 1 }).select('subject state errorCode createdAt').lean() : [],
    ]);
    if (proofs?.length) {
      await auditView(req, payment, { part: 'text' });
    }
    let review = null;
    if (reviewer) {
      const reviewing = REVIEW_STATES.includes(payment.state);
      const refunds = await Refund.find({ paymentId: payment._id }).sort({ createdAt: 1 }).lean();
      const allocation = await TransactionAllocation.findOne({ paymentId: payment._id }).lean();
      const open = refunds.find((refund) => refund.state === 'requested') ?? null;
      const assessment = reviewing ? await assessPayment(payment) : null;
      const credit = allocation && (await BankTransaction.findById(allocation.bankTransactionId).lean());
      const leftMinor = allocation ? allocation.allocatedMinor - refunds.filter((refund) => refund.state === 'sent').reduce((sum, refund) => sum + refund.amountMinor, 0) : 0;
      const canReverse = Boolean(allocation) && REVERSAL_STATES.includes(payment.state);
      review = {
        reviewing,
        assessment,
        extra: Boolean(assessment) && needsExtraConfirmation(assessment.risk),
        canReopen: REOPEN_STATES.includes(payment.state),
        canRefund: REFUND_STATES.includes(payment.state),
        credits: payment.qrShownAt ? await findCreditsFor(payment) : { matched: null, candidates: [] },
        allocation: allocation && { ...allocation, credit },
        refunds,
        open,
        transfers: open ? await findTransfersFor(open) : [],
        canReverse,
        reversals: canReverse ? await findReversalsFor(payment, credit, leftMinor) : [],
        leftMinor,
      };
    }
    res.status(error?.status ?? 200).render('admin/payment', {
      title: payment.publicId,
      base: `/admin/payments/${payment.publicId}`,
      payment,
      projectName: project?.name,
      methodName: method?.displayName,
      proofs,
      events,
      emails,
      review,
      plainMoney,
      error: error?.message ?? null,
      form,
      values: form ? req.body : {},
    });
  }

  // Run a decision, then show the payment again, or show the problem above the form that caused it.
  const act = (form, permission, work) => [
    requirePermission(permission),
    requireRecentAuthFor(pageOf),
    async (req, res) => {
      const payment = await findPayment(req);
      try {
        const codeConfirmed = await confirmCode(req);
        await work(req, { paymentId: payment._id, version: Number(req.body.version), reason: req.body.reason, codeConfirmed });
      } catch (error) {
        if (!(error instanceof AppError) || error.status === 404) {
          throw error;
        }
        await renderPayment(req, res, { error, form });
        return;
      }
      res.redirect(303, pageOf(req));
    },
  ];

  router.get('/:id', requirePermission(...READ), (req, res) => renderPayment(req, res));
  router.post('/:id/approve', ...act('approve', 'payments.decide', (req, input) => approvePayment({ ...input, creditId: idOf(req.body.credit) }, actorOf(req))));
  router.post('/:id/correct', ...act('correct', 'payments.decide', (req, input) => requestCorrection(input, actorOf(req))));
  router.post('/:id/reject', ...act('reject', 'payments.decide', (req, input) => rejectPayment(input, actorOf(req))));
  router.post('/:id/reopen', ...act('reopen', 'payments.decide', (req, input) => reopenPayment(input, actorOf(req))));
  router.post('/:id/refunds', ...act('refund', 'refunds.manage', (req, input) =>
    requestRefund({ ...input, amountMinor: parseMoney(req.body.amount, { min: 1 }), destination: req.body.destination }, actorOf(req))));
  router.post('/:id/refunds/:refund/sent', ...act('sent', 'refunds.manage', (req, input) =>
    confirmRefund({ ...input, refundId: idOf(req.params.refund), transferId: idOf(req.body.transfer) }, actorOf(req))));
  router.post('/:id/refunds/:refund/cancel', ...act('cancel', 'refunds.manage', (req, input) =>
    cancelRefund({ ...input, refundId: idOf(req.params.refund) }, actorOf(req))));

  router.post('/:id/dispute', ...act('dispute', 'refunds.manage', (req, input) => openDispute(input, actorOf(req))));
  router.post('/:id/dispute/close', ...act('undispute', 'refunds.manage', (req, input) => closeDispute(input, actorOf(req))));
  router.post('/:id/reverse', ...act('reverse', 'refunds.manage', (req, input) =>
    reversePayment({ ...input, transferId: idOf(req.body.transfer) }, actorOf(req))));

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
