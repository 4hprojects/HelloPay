import express from 'express';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, notFound } from '../../lib/errors.js';
import { requirePermission, requireRecentAuth } from '../../middleware/auth.js';
import { writeAudit } from '../audit/audit.js';
import { MAX_AMOUNT_MINOR } from '../payments/payment.input.js';
import { actorOf } from '../projects/project.admin.js';
import { Project } from '../projects/project.model.js';
import { PaymentMethod, PROVIDERS } from './method.model.js';
import { ADAPTERS } from './providers.js';

/** Read an amount such as "1,099.00" into minor units without floating-point math. */
export function parseMoney(text) {
  const match = /^(\d{1,3}(?:,?\d{3})*)(?:\.(\d{2}))?$/.exec(String(text ?? '').trim());
  const minor = match ? Number(match[1].replaceAll(',', '') + (match[2] ?? '00')) : NaN;
  if (!Number.isSafeInteger(minor) || minor < 100 || minor > MAX_AMOUNT_MINOR) {
    throw new AppError(422, 'INVALID_AMOUNT', 'Enter amounts from 1.00 to 250,000.00.');
  }
  return minor;
}

const snapshot = (method) =>
  method && {
    displayName: method.displayName,
    payeeName: method.payeeName,
    maskedAccount: method.maskedAccount,
    minMinor: method.minMinor,
    maxMinor: method.maxMinor,
    enabled: method.enabled,
    projectIds: method.projectIds.map(String),
    version: method.version,
  };

function parseSettings(body) {
  const text = (field, max, label) => {
    const value = String(body[field] ?? '').trim();
    if (!value || value.length > max) {
      throw new AppError(422, 'INVALID_METHOD', `Enter the ${label}.`);
    }
    return value;
  };
  const lastDigits = String(body.lastDigits ?? '').trim();
  // Refuse full account numbers: only the last digits may be stored.
  if (lastDigits && !/^\d{2,4}$/.test(lastDigits)) {
    throw new AppError(422, 'INVALID_ACCOUNT', 'Enter only the last 2 to 4 digits of the account, never the full number.');
  }
  const settings = {
    displayName: text('displayName', 60, 'name customers see'),
    payeeName: text('payeeName', 120, 'payee name'),
    maskedAccount: lastDigits || null,
    minMinor: parseMoney(body.min),
    maxMinor: parseMoney(body.max),
    enabled: body.enabled === 'on',
    projectIds: [body.projectIds ?? []].flat().filter((id) => mongoose.isValidObjectId(id)),
  };
  if (settings.minMinor > settings.maxMinor) {
    throw new AppError(422, 'INVALID_AMOUNT', 'The lowest amount is higher than the highest amount.');
  }
  return { settings, reason: text('reason', 500, 'reason for the change') };
}

export function createMethodAdminRouter() {
  const router = express.Router();
  router.use(requirePermission('methods.manage'));
  router.param('provider', (_req, _res, next, provider) => {
    next(PROVIDERS.includes(provider) ? undefined : notFound('That method does not exist.'));
  });
  const scope = (provider) => ({ environment: config.environment, provider, currency: 'PHP' });
  const plain = (minor) => `${String(minor).slice(0, -2)}.${String(minor).slice(-2)}`;

  router.get('/', async (_req, res) => {
    const methods = await PaymentMethod.find({ environment: config.environment, currency: 'PHP' }).lean();
    res.render('admin/methods', {
      title: 'Bank accounts',
      rows: PROVIDERS.map((provider) => ({
        provider,
        adapter: ADAPTERS[provider],
        eligible: ADAPTERS[provider].eligibility({}).available,
        method: methods.find((method) => method.provider === provider) ?? null,
      })),
    });
  });

  async function renderForm(req, res, error = null) {
    const { provider } = req.params;
    const method = await PaymentMethod.findOne(scope(provider)).lean();
    const values = error
      ? { ...req.body, projectIds: [req.body.projectIds ?? []].flat() }
      : {
          displayName: method?.displayName ?? ADAPTERS[provider].name,
          payeeName: method?.payeeName,
          lastDigits: method?.maskedAccount,
          min: plain(method?.minMinor ?? 100),
          max: plain(method?.maxMinor ?? MAX_AMOUNT_MINOR),
          enabled: method?.enabled ? 'on' : '',
          projectIds: (method?.projectIds ?? []).map(String),
        };
    res.status(error?.status ?? 200).render('admin/method', {
      title: ADAPTERS[provider].name,
      provider,
      version: method?.version ?? 0,
      values,
      projects: await Project.find().sort({ name: 1 }).lean(),
      error: error?.message ?? null,
    });
  }

  router.get('/:provider', requireRecentAuth, (req, res) => renderForm(req, res));

  router.post('/:provider', requireRecentAuth, async (req, res) => {
    const { provider } = req.params;
    try {
      const { settings, reason } = parseSettings(req.body);
      const expectedVersion = Number(req.body.version);
      await withTransaction(async (session) => {
        const before = await PaymentMethod.findOne(scope(provider)).session(session).lean();
        if ((before?.version ?? 0) !== expectedVersion) {
          throw new AppError(409, 'VERSION_CONFLICT', 'Someone else changed these settings. Reload the page and try again.');
        }
        const method = await PaymentMethod.findOneAndUpdate(
          scope(provider),
          { $set: { ...settings, version: expectedVersion + 1 } },
          { session, upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true },
        );
        await writeAudit(
          { ...actorOf(req), action: 'method.update', entityType: 'payment_method', entityId: provider, before: snapshot(before), after: snapshot(method), reason },
          session,
        );
      });
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      await renderForm(req, res, error);
      return;
    }
    res.redirect(303, '/admin/methods');
  });

  return router;
}
