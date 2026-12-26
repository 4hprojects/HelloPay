import express from 'express';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import {
  createSession,
  renewSession,
  requirePermission,
  requireRecentAuth,
  requireUser,
} from '../../middleware/auth.js';
import { csrf, noStore } from '../../middleware/security.js';
import { AuditLog, writeAudit } from '../audit/audit.js';
import { bankSummaries, createCapacityAdminRouter } from '../capacity/capacity.admin.js';
import { readDays } from '../capacity/period.js';
import { createPaymentAdminRouter } from '../payments/payment.admin.js';
import { createQueueRouter, createReviewRouter } from '../review/review.admin.js';
import { REVIEW_STATES } from '../review/review.service.js';
import { config } from '../../config/index.js';
import { Payment } from '../payments/payment.model.js';
import { createProjectAdminRouter } from '../projects/project.admin.js';
import { createMethodAdminRouter } from '../providers/method.admin.js';
import {
  beginMfaEnrolment,
  checkPassword,
  checkSecondFactor,
  confirmMfaEnrolment,
} from './auth.service.js';
import { createEmailAdminRouter } from '../email/email.admin.js';
import { emailHealth } from '../email/email.service.js';
import { createHealthRouter, openAlerts } from '../monitoring/health.admin.js';
import { createReportRouter } from '../reports/report.admin.js';
import { createWebhookAdminRouter } from '../webhooks/webhook.admin.js';
import { webhookHealth } from '../webhooks/webhook.service.js';
import { createAccountRouter } from './account.admin.js';
import { can, ROLE_LABELS } from './roles.js';
import { createStaffRouter } from './staff.admin.js';
import { totpUri } from './totp.js';
import { User } from './user.model.js';

const AUDIT_PAGE = 100;
const PENDING_MS = 10 * 60_000;
const SIGN_IN_ERROR =
  'Those details did not work. After several failed attempts, sign-in pauses for 15 minutes.';

const signedIn = (user) => ({
  auth: {
    userId: String(user._id),
    sessionVersion: user.sessionVersion,
    signedInAt: Date.now(),
    verifiedAt: Date.now(),
  },
});

function requirePending(req, res, next) {
  const pending = req.session.pending;
  if (!pending || Date.now() - pending.at > PENDING_MS) {
    delete req.session.pending;
    res.redirect(303, '/admin/login');
    return;
  }
  next();
}

export function createAdminRouter(limiters) {
  const router = express.Router();
  router.use(noStore, createSession(), express.urlencoded({ extended: false, limit: '20kb' }), csrf);

  const fail = (res, view, title) =>
    res.status(401).render(view, { title, error: SIGN_IN_ERROR });

  router.get('/login', (_req, res) => {
    res.render('admin/login', { title: 'Sign in', error: null });
  });

  router.post('/login', limiters.signIn, async (req, res) => {
    const user = await checkPassword(req.body.email, req.body.password, req);
    if (!user) {
      fail(res, 'admin/login', 'Sign in');
      return;
    }
    await renewSession(req, { pending: { userId: String(user._id), at: Date.now() } });
    res.redirect(303, user.mfa.enabledAt ? '/admin/code' : '/admin/setup');
  });

  router.get('/code', requirePending, (_req, res) => {
    res.render('admin/code', { title: 'Enter your code', error: null });
  });

  router.post('/code', limiters.signIn, requirePending, async (req, res) => {
    const user = await checkSecondFactor(req.session.pending.userId, req.body.code, req);
    if (!user) {
      fail(res, 'admin/code', 'Enter your code');
      return;
    }
    await renewSession(req, signedIn(user));
    res.redirect(303, '/admin');
  });

  const renderSetup = async (req, res, error) => {
    const { user, secret } = await beginMfaEnrolment(req.session.pending.userId);
    res.status(error ? 401 : 200).render('admin/setup', {
      title: 'Set up two-step sign-in',
      error,
      secret: secret.match(/.{4}/g).join(' '),
      qr: await QRCode.toDataURL(totpUri(secret, user.email), { margin: 4, width: 220 }),
    });
  };

  router.get('/setup', requirePending, (req, res) => renderSetup(req, res, null));

  router.post('/setup', limiters.signIn, requirePending, async (req, res) => {
    const { userId } = req.session.pending;
    const codes = await confirmMfaEnrolment(userId, req.body.code, req);
    if (!codes) {
      await renderSetup(req, res, SIGN_IN_ERROR);
      return;
    }
    await renewSession(req, signedIn(await User.findById(userId)));
    res.render('admin/recovery', { title: 'Save your recovery codes', codes });
  });

  router.use(requireUser);

  router.get('/', async (req, res) => {
    const banks = can(req.user, 'capacity.read') ? await bankSummaries() : [];
    const waiting = can(req.user, 'proofs.read') ? await Payment.countDocuments({ environment: config.environment, state: { $in: REVIEW_STATES } }) : null;
    const updates = can(req.user, 'webhooks.manage') ? await webhookHealth() : null;
    const alerts = can(req.user, 'health.read') ? await openAlerts() : null;
    const emails = can(req.user, 'emails.manage') ? await emailHealth() : null;
    res.render('admin/overview', { title: 'Overview', banks, waiting, updates, emails, alerts, labels: ROLE_LABELS });
  });

  router.get('/confirm', (_req, res) => {
    res.render('admin/confirm', { title: 'Confirm it is you', error: null });
  });

  router.post('/confirm', limiters.signIn, async (req, res) => {
    const user = await checkPassword(req.user.email, req.body.password, req);
    const confirmed = user && (await checkSecondFactor(user._id, req.body.code, req));
    if (!confirmed) {
      fail(res, 'admin/confirm', 'Confirm it is you');
      return;
    }
    const next = req.session.returnTo ?? '/admin';
    await renewSession(req, { auth: { ...req.session.auth, verifiedAt: Date.now() } });
    res.redirect(303, next);
  });

  router.post('/logout', async (req, res) => {
    await writeAudit({
      actorType: 'user',
      actorId: String(req.user._id),
      action: 'auth.sign_out',
      correlationId: req.correlationId,
    });
    await new Promise((resolve, reject) => {
      req.session.destroy((error) => (error ? reject(error) : resolve()));
    });
    res.clearCookie('hellopay.sid', { path: '/admin' });
    res.redirect(303, '/admin/login');
  });

  router.use('/account', createAccountRouter());
  router.use('/staff', createStaffRouter());
  router.use('/projects', createProjectAdminRouter());
  router.use('/limits', createCapacityAdminRouter());
  router.use('/methods', createMethodAdminRouter());
  router.use('/payments', createPaymentAdminRouter());
  router.use('/payments', createReviewRouter());
  router.use('/review', createQueueRouter());
  router.use('/updates', createWebhookAdminRouter());
  router.use('/emails', createEmailAdminRouter());
  router.use('/reports', createReportRouter());
  router.use('/health', createHealthRouter());

  router.get('/audit', requirePermission('audit.read'), requireRecentAuth, async (req, res) => {
    const text = (name) => (typeof req.query[name] === 'string' ? req.query[name].trim().slice(0, 100) : '');
    const [action, person, item, before] = ['action', 'person', 'item', 'before'].map(text);
    const { error, match, from, to } = readDays(req.query);
    const [actions, people] = await Promise.all([
      AuditLog.distinct('action', { environment: config.environment }),
      User.find({ environment: config.environment }).select('name').sort({ name: 1 }).lean(),
    ]);
    const found = error ? [] : await AuditLog.find({
      environment: config.environment,
      ...match,
      ...(action ? { action } : {}),
      ...(person ? { actorType: 'user', actorId: person } : {}),
      ...(item ? { entityId: item } : {}),
      ...(mongoose.isValidObjectId(before) ? { _id: { $lt: before } } : {}),
    }).sort({ _id: -1 }).limit(AUDIT_PAGE + 1).lean();
    const entries = found.slice(0, AUDIT_PAGE);
    res.status(error ? 422 : 200).render('admin/audit', {
      title: 'Audit log', entries, error, actions, people, filters: { action, person, item, from, to },
      names: new Map(people.map((user) => [String(user._id), user.name])),
      next: found.length > AUDIT_PAGE ? new URLSearchParams({ action, person, item, from, to, before: String(entries.at(-1)._id) }).toString() : null,
    });
  });

  return router;
}
