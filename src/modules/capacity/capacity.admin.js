import express from 'express';
import mongoose from 'mongoose';
import { AppError, notFound } from '../../lib/errors.js';
import { parseMoney, plainMoney } from '../../lib/money.js';
import { requirePermission, requireRecentAuth, requireRecentAuthFor } from '../../middleware/auth.js';
import { codeCheck } from '../auth/auth.service.js';
import { Payment } from '../payments/payment.model.js';
import { actorOf } from '../projects/project.admin.js';
import { ADAPTERS } from '../providers/providers.js';
import { BankReconciliation, BankTransaction, CheckoutReservation, CLASSIFICATIONS, OPEN_STATES, POLICY_CAP_MINOR } from './capacity.model.js';
import { capacityOf, classifyCredit, describeCapacity, findPaymentsFor, recordTransaction, reconcile, updateAccount, voidTransaction } from './capacity.service.js';
import { parseManilaTime, periodStart, toManilaInput } from './period.js';

const BANKS = Object.keys(ADAPTERS).filter((provider) => ADAPTERS[provider].kind === 'manual_qr');
const ANY_AMOUNT = { min: 0 };

async function summaryOf(provider) {
  const capacity = await capacityOf(provider);
  return { provider, name: ADAPTERS[provider].name, ...capacity, display: describeCapacity(capacity) };
}

export const bankSummaries = () => Promise.all(BANKS.map(summaryOf));

const readTime = (value) => {
  const time = parseManilaTime(value);
  if (!time) {
    throw new AppError(422, 'INVALID_DATE', 'Enter a valid date and time.');
  }
  return time;
};
const readText = (value, max, label, required = false) => {
  const text = String(value ?? '').trim();
  if (text.length > max || (required && text.length < 5)) {
    throw new AppError(422, 'INVALID_TEXT', required ? `Enter the ${label}: 5 to ${max} characters.` : `The ${label} can be at most ${max} characters.`);
  }
  return text;
};
const readClassification = (value) => {
  if (!CLASSIFICATIONS.includes(value)) {
    throw new AppError(422, 'CLASSIFICATION_REQUIRED', 'Say what the money was for.');
  }
  return value;
};

export function createCapacityAdminRouter() {
  const router = express.Router();
  router.use(requirePermission('capacity.read'));
  router.param('bank', (_req, _res, next, bank) => {
    next(BANKS.includes(bank) ? undefined : notFound('That bank does not exist.'));
  });

  router.get('/', async (_req, res) => {
    res.render('admin/limits', { title: 'Bank limits', banks: await bankSummaries() });
  });

  async function renderBank(req, res, { error = null, form = null } = {}) {
    const bank = await summaryOf(req.params.bank);
    const accountId = bank.account._id;
    const [transactions, checks, open] = await Promise.all([
      BankTransaction.find({ accountId }).sort({ receiptAt: -1, _id: -1 }).limit(50).lean(),
      BankReconciliation.find({ accountId }).sort({ coveredThrough: -1 }).limit(5).lean(),
      CheckoutReservation.find({ accountId, state: { $in: OPEN_STATES } }).sort({ _id: 1 }).limit(100).lean(),
    ]);
    // Unexplained credits block releases, so always list them, however old.
    const unexplained = await BankTransaction.find({ accountId, direction: 'in', classification: 'unknown', voidedAt: null }).sort({ receiptAt: 1 }).limit(50).lean();
    const payments = await Payment.find({ _id: { $in: open.map((item) => item.paymentId) } }).select('publicId state').lean();
    res.status(error?.status ?? 200).render('admin/limit', {
      title: `${bank.name} limits`,
      bank,
      transactions,
      unexplained: await Promise.all(unexplained.map(async (credit) => ({ ...credit, suggestions: await findPaymentsFor(credit) }))),
      checks,
      open: open.map((item) => ({ ...item, payment: payments.find((payment) => payment._id.equals(item.paymentId)) })),
      error: error?.message ?? null,
      form,
      values: form ? req.body : {},
      now: toManilaInput(new Date()),
      monthStart: periodStart(bank.period.periodKey),
    });
  }

  async function renderSettings(req, res, { error = null, form = null } = {}) {
    const bank = await summaryOf(req.params.bank);
    res.status(error?.status ?? 200).render('admin/limit-settings', {
      title: `${bank.name} settings`, bank, error: error?.message ?? null, values: form ? req.body : null, policyCap: POLICY_CAP_MINOR, plainMoney,
    });
  }

  // Run a change, then return to the page, or show the problem above the form that caused it.
  const change = (form, work, render = renderBank) => async (req, res) => {
    try {
      await work(req);
    } catch (error) {
      if (!(error instanceof AppError) || error.status === 404) {
        throw error;
      }
      await render(req, res, { error, form });
      return;
    }
    res.redirect(303, `/admin/limits/${req.params.bank}`);
  };
  const bankPage = requireRecentAuthFor((req) => `/admin/limits/${req.params.bank}`);
  const forFinance = [requirePermission('reconciliation.manage'), bankPage];

  router.get('/:bank', requireRecentAuth, (req, res) => renderBank(req, res));

  router.post('/:bank/transactions', ...forFinance, change('transaction', (req) => {
    const { body } = req;
    if (!['in', 'out'].includes(body.direction)) {
      throw new AppError(422, 'DIRECTION_REQUIRED', 'Choose money in or money out.');
    }
    return recordTransaction(
      req.params.bank,
      {
        direction: body.direction,
        amountMinor: parseMoney(body.amount, { min: 1 }),
        receiptAt: readTime(body.receiptAt),
        reference: readText(body.reference, 80, 'bank reference'),
        note: readText(body.note, 300, 'note'),
        classification: body.direction === 'in' ? readClassification(body.classification) : 'external',
        paymentId: String(body.paymentId ?? ''),
        confirmedDistinct: body.distinct === 'on',
      },
      actorOf(req),
    );
  }));

  router.post('/:bank/transactions/:id/classify', ...forFinance, change('classify', (req) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw notFound();
    }
    const classification = readClassification(req.body.classification);
    if (classification === 'unknown') {
      throw new AppError(422, 'CLASSIFICATION_REQUIRED', 'Say what the money was for.');
    }
    return classifyCredit(req.params.bank, req.params.id, { classification, paymentId: String(req.body.paymentId ?? '') }, actorOf(req));
  }));

  router.post('/:bank/transactions/:id/remove', ...forFinance, change('remove', async (req) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw notFound();
    }
    await voidTransaction(req.params.bank, req.params.id, { reason: req.body.reason, codeConfirmed: codeCheck(req) }, actorOf(req));
  }));

  router.get('/:bank/transactions/:id/remove', ...forFinance, async (req, res) => {
    const bank = await summaryOf(req.params.bank);
    const entry = mongoose.isValidObjectId(req.params.id) ? await BankTransaction.findOne({ _id: req.params.id, accountId: bank.account._id, voidedAt: null }).lean() : null;
    if (!entry) {
      throw notFound('That entry does not exist or is already removed.');
    }
    res.render('admin/remove-entry', { title: 'Remove a bank entry', bank, entry });
  });

  router.post('/:bank/checks', ...forFinance, change('check', (req) => {
    const now = new Date();
    const minute = readTime(req.body.coveredThrough);
    // "11:59 PM" covers that whole minute, but never the future.
    const coveredThrough = new Date(Math.min(minute.getTime() + 59_999, Math.max(now.getTime(), minute.getTime())));
    return reconcile(req.params.bank, { coveredThrough, statementGrossMinor: parseMoney(req.body.total, ANY_AMOUNT) }, actorOf(req), now);
  }));

  const settingsPage = requireRecentAuthFor((req) => `/admin/limits/${req.params.bank}/settings`);
  router.get('/:bank/settings', requirePermission('methods.manage'), settingsPage, (req, res) => renderSettings(req, res));

  router.post('/:bank/settings', requirePermission('methods.manage'), settingsPage, change('settings', (req) =>
    updateAccount(
      req.params.bank,
      {
        capMinor: parseMoney(req.body.cap, ANY_AMOUNT),
        bufferMinor: parseMoney(req.body.buffer, ANY_AMOUNT),
        staleHours: Number(req.body.staleHours),
        paused: req.body.paused === 'on',
        reason: readText(req.body.reason, 500, 'reason for the change', true),
        version: Number(req.body.version),
      },
      actorOf(req),
    ), renderSettings));

  return router;
}
