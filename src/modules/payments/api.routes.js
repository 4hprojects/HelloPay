import express from 'express';
import { AppError } from '../../lib/errors.js';
import { maskEmail } from '../../lib/present.js';
import { authenticateKey } from '../projects/project.service.js';
import { listMethods } from '../providers/providers.js';
import { returnedMinor } from '../review/refund.model.js';
import { MAX_AMOUNT_MINOR, MIN_AMOUNT_MINOR, parseIdempotencyKey, parsePaymentInput } from './payment.input.js';
import { CURRENCIES } from './payment.model.js';
import { cancelPayment, checkoutUrl, createPayment, findProjectPayment } from './payment.service.js';

const statusView = async (payment) => ({
  paymentId: payment.publicId,
  orderId: payment.orderId,
  status: payment.state,
  version: payment.version,
  amountMinor: payment.amountMinor,
  refundedMinor: await returnedMinor(payment._id),
  currency: payment.currency,
  verifiedAt: payment.verifiedAt,
});

const detailView = async (payment) => ({
  ...(await statusView(payment)),
  description: payment.description,
  customer: { id: payment.customer.id, email: maskEmail(payment.customer.email) },
  returnUrl: payment.returnUrl,
  expiresAt: payment.expiresAt,
  createdAt: payment.createdAt,
});

async function authenticate(req, res, next) {
  const [, key] = /^Bearer (\S+)$/i.exec(req.get('authorization') ?? '') ?? [];
  const identity = await authenticateKey(key);
  if (!identity) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    throw new AppError(401, 'INVALID_CREDENTIAL', 'The project key is missing, wrong, expired or revoked.');
  }
  Object.assign(req, identity, { actor: { actorType: 'project', actorId: String(identity.credential._id) } });
  next();
}

const requireScope = (scope) => (req, _res, next) => {
  if (!req.credential.scopes.includes(scope)) {
    throw new AppError(403, 'SCOPE_REQUIRED', `This key does not allow ${scope}.`);
  }
  next();
};

export function createApiRouter(limiters) {
  const router = express.Router();
  router.use(limiters.apiAuth, authenticate, limiters.api, express.json({ limit: '20kb' }));

  router.post('/payments', requireScope('payments:create'), async (req, res) => {
    const idempotencyKey = parseIdempotencyKey(req.get('idempotency-key'));
    const { input, requestHash } = parsePaymentInput(req.body, req.project);
    const { payment, created } = await createPayment({
      project: req.project,
      input,
      requestHash,
      idempotencyKey,
      actor: req.actor,
    });
    res.status(created ? 201 : 200).json({ ...(await detailView(payment)), checkoutUrl: checkoutUrl(payment) });
  });

  router.get('/payments/:id', requireScope('payments:read'), async (req, res) => {
    res.json(await detailView(await findProjectPayment(req.project, req.params.id)));
  });

  router.get('/payments/:id/status', requireScope('payments:read'), async (req, res) => {
    res.json(await statusView(await findProjectPayment(req.project, req.params.id)));
  });

  router.post('/payments/:id/cancel', requireScope('payments:cancel'), async (req, res) => {
    res.json(await statusView(await cancelPayment(req.project, req.params.id, req.actor)));
  });

  router.get('/payment-methods', requireScope('payments:read'), async (req, res) => {
    const { currency } = req.query;
    const amountMinor = Number(req.query.amountMinor);
    if (!CURRENCIES.includes(currency) || !Number.isSafeInteger(amountMinor) || amountMinor < MIN_AMOUNT_MINOR || amountMinor > MAX_AMOUNT_MINOR) {
      throw new AppError(422, 'INVALID_QUERY', 'Send a supported currency and an amountMinor within range.');
    }
    const methods = await listMethods({ projectId: req.project._id, currency, amountMinor });
    res.json({
      methods: methods.map(({ provider, displayName, kind, available }) => ({ provider, displayName, kind, available })),
    });
  });

  return router;
}
