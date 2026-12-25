// Reports read the live records, so a correction made later also changes an earlier month. month.service.js keeps fixed copies.
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { plainMoney } from '../../lib/money.js';
import { projectFilter } from '../auth/roles.js';
import { BankTransaction, ReceivingAccount } from '../capacity/capacity.model.js';
import { parseManilaTime, toManilaInput } from '../capacity/period.js';
import { EmailMessage } from '../email/email.model.js';
import { TransactionAllocation } from '../payments/allocation.model.js';
import { CURRENCIES, Payment } from '../payments/payment.model.js';
import { STATES } from '../payments/states.js';
import { Project } from '../projects/project.model.js';
import { PaymentMethod, PROVIDERS } from '../providers/method.model.js';
import { ADAPTERS } from '../providers/providers.js';
import { Refund } from '../review/refund.model.js';
import { csvRow } from './csv.js';

const DAY = 86_400_000;
const MAX_DAYS = 366;
export const MAX_ROWS = 50_000;
const WAITING = ['proof_submitted', 'processing', 'pending_manual_verification', 'review_required', 'correction_required'];
const scope = { environment: config.environment };
const refuse = (code, message) => new AppError(422, code, message);
const today = (now) => toManilaInput(now).slice(0, 10);
const nameOf = (provider) => (provider ? ADAPTERS[provider].name : 'Not chosen');

/** Read the filters and limit them to what this user may see. Dates are whole days in Manila. */
export async function readFilters(query, user, now = new Date()) {
  const to = String(query.to || today(now));
  const from = String(query.from || `${to.slice(0, 8)}01`);
  const [start, last] = [parseManilaTime(`${from}T00:00`), parseManilaTime(`${to}T00:00`)];
  if (!start || !last || last < start) {
    throw refuse('INVALID_DATES', 'Choose a first day that is not after the last day.');
  }
  if ((last - start) / DAY >= MAX_DAYS) {
    throw refuse('RANGE_TOO_LONG', 'Choose at most one year.');
  }
  const pick = (name, allowed) => (allowed.includes(query[name]) ? query[name] : '');
  const allowed = projectFilter(user, 'reports.read');
  const projects = await Project.find({ ...scope, ...(allowed.projectId ? { _id: allowed.projectId } : {}) }).select('name slug').sort({ name: 1 }).lean();
  const project = pick('project', projects.map((item) => String(item._id)));
  if (query.project && !project) {
    throw new AppError(404, 'NOT_FOUND', 'That project does not exist.');
  }
  return {
    from, to, start, end: new Date(last.getTime() + DAY),
    project, projects,
    provider: pick('provider', PROVIDERS),
    currency: pick('currency', CURRENCIES),
    status: pick('status', STATES),
    // Bank and email numbers belong to no single project.
    global: !allowed.projectId && !project,
    projectMatch: project ? { projectId: new mongoose.Types.ObjectId(project) } : allowed,
  };
}

const within = ({ start, end }) => ({ $gte: start, $lt: end });
const moneyMatch = (filters) => ({ ...scope, ...filters.projectMatch, ...(filters.currency ? { currency: filters.currency } : {}) });

/** The bank that actually received each payment, by payment. The customer may have chosen another one first. */
async function receivingBanks(paymentIds) {
  const [allocations, accounts] = await Promise.all([TransactionAllocation.find({ paymentId: { $in: paymentIds } }).lean(), ReceivingAccount.find(scope).lean()]);
  const entries = await BankTransaction.find({ _id: { $in: allocations.map((item) => item.bankTransactionId) } }).select('accountId receiptAt').lean();
  const entryOf = new Map(entries.map((entry) => [String(entry._id), entry]));
  const providerOf = new Map(accounts.map((account) => [String(account._id), account.provider]));
  return new Map(allocations.map((item) => {
    const entry = entryOf.get(String(item.bankTransactionId));
    return [String(item.paymentId), { provider: providerOf.get(String(entry?.accountId)) ?? null, receiptAt: entry?.receiptAt ?? null, allocatedMinor: item.allocatedMinor }];
  }));
}

/** Verified sales and refunds per project, bank and currency. Currencies are never added together. */
async function sales(filters) {
  const match = moneyMatch(filters);
  const [payments, refunds] = await Promise.all([
    Payment.find({ ...match, verifiedAt: within(filters) }).select('projectId currency amountMinor').lean(),
    Refund.find({ ...match, state: 'sent', closedAt: within(filters) }).select('projectId currency amountMinor paymentId').lean(),
  ]);
  const banks = await receivingBanks([...payments.map((item) => item._id), ...refunds.map((item) => item.paymentId)]);
  const names = new Map(filters.projects.map((project) => [String(project._id), project.name]));
  const rows = new Map();
  const add = (item, paymentId, fields) => {
    const provider = banks.get(String(paymentId))?.provider ?? null;
    if (filters.provider && provider !== filters.provider) {
      return;
    }
    const key = [item.projectId, provider, item.currency].join(' ');
    const row = rows.get(key) ?? { projectId: item.projectId, project: names.get(String(item.projectId)), bank: nameOf(provider), currency: item.currency, count: 0, verifiedMinor: 0, refundedMinor: 0 };
    for (const [field, amount] of Object.entries(fields)) {
      row[field] += amount;
    }
    rows.set(key, row);
  };
  for (const item of payments) {
    add(item, item._id, { count: 1, verifiedMinor: item.amountMinor });
  }
  for (const item of refunds) {
    add(item, item.paymentId, { refundedMinor: item.amountMinor });
  }
  return [...rows.values()].sort((a, b) => `${a.project}${a.bank}${a.currency}`.localeCompare(`${b.project}${b.bank}${b.currency}`));
}

async function methodMatch(provider) {
  return provider ? { methodId: { $in: await PaymentMethod.distinct('_id', { ...scope, provider }) } } : {};
}

async function bankDays(filters) {
  const accounts = await ReceivingAccount.find({ ...scope, ...(filters.provider ? { provider: filters.provider } : {}), ...(filters.currency ? { currency: filters.currency } : {}) }).lean();
  const live = { accountId: { $in: accounts.map((account) => account._id) }, voidedAt: null };
  const [groups, unmatched] = await Promise.all([
    BankTransaction.aggregate([
      { $match: { ...live, receiptAt: within(filters) } },
      { $group: { _id: { account: '$accountId', day: { $dateToString: { date: '$receiptAt', format: '%Y-%m-%d', timezone: '+08:00' } }, direction: '$direction' }, count: { $sum: 1 }, total: { $sum: '$amountMinor' } } },
    ]),
    BankTransaction.aggregate([{ $match: { ...live, direction: 'in', classification: 'unknown' } }, { $group: { _id: '$currency', count: { $sum: 1 }, total: { $sum: '$amountMinor' } } }]),
  ]);
  const days = new Map();
  for (const { _id, count, total } of groups) {
    const account = accounts.find((item) => item._id.equals(_id.account));
    const key = `${_id.day} ${account.provider}`;
    const day = days.get(key) ?? { day: _id.day, bank: nameOf(account.provider), currency: account.currency, inCount: 0, inMinor: 0, outCount: 0, outMinor: 0 };
    day[`${_id.direction}Count`] = count;
    day[`${_id.direction}Minor`] = total;
    days.set(key, day);
  }
  return { days: [...days.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([, day]) => day), unmatched };
}

export async function buildReport(filters) {
  const match = { ...moneyMatch(filters), ...(await methodMatch(filters.provider)) };
  const byCurrency = (extra) => Payment.aggregate([{ $match: { ...match, ...extra } }, { $group: { _id: '$currency', count: { $sum: 1 }, total: { $sum: '$amountMinor' } } }, { $sort: { _id: 1 } }]);
  const [rows, created, waiting, bank, emails] = await Promise.all([
    sales(filters),
    byCurrency({ createdAt: within(filters), ...(filters.status ? { state: filters.status } : {}) }),
    byCurrency({ state: { $in: WAITING } }),
    filters.global ? bankDays(filters) : null,
    filters.global ? EmailMessage.aggregate([{ $match: { ...scope, createdAt: within(filters) } }, { $group: { _id: '$state', count: { $sum: 1 } } }]) : null,
  ]);
  const totals = new Map();
  for (const row of rows) {
    const total = totals.get(row.currency) ?? { currency: row.currency, count: 0, verifiedMinor: 0, refundedMinor: 0 };
    total.count += row.count;
    total.verifiedMinor += row.verifiedMinor;
    total.refundedMinor += row.refundedMinor;
    totals.set(row.currency, total);
  }
  return { rows, totals: [...totals.values()], created, waiting, bank, emails };
}

const stamp = (date) => (date ? toManilaInput(date).replace('T', ' ') : '');

async function limited(model, filter) {
  if ((await model.countDocuments(filter)) > MAX_ROWS) {
    throw refuse('TOO_MANY_ROWS', `That is more than ${MAX_ROWS.toLocaleString('en')} rows. Choose fewer days.`);
  }
  return model.find(filter).sort({ _id: 1 }).lean();
}

async function exportPayments(filters) {
  const payments = await limited(Payment, { ...moneyMatch(filters), ...(await methodMatch(filters.provider)), createdAt: within(filters), ...(filters.status ? { state: filters.status } : {}) });
  const ids = payments.map((payment) => payment._id);
  const [banks, refunds] = await Promise.all([receivingBanks(ids), Refund.aggregate([{ $match: { paymentId: { $in: ids }, state: 'sent' } }, { $group: { _id: '$paymentId', total: { $sum: '$amountMinor' } } }])]);
  const refunded = new Map(refunds.map((item) => [String(item._id), item.total]));
  const slugs = new Map(filters.projects.map((project) => [String(project._id), project.slug]));
  return {
    header: ['Payment ID', 'Project', 'Order', 'Description', 'Status', 'Currency', 'Amount', 'Refunded', 'Received by', 'Created (Manila)', 'Verified (Manila)'],
    rows: payments.map((payment) => {
      const bank = banks.get(String(payment._id));
      return [payment.publicId, slugs.get(String(payment.projectId)), payment.orderId, payment.description, payment.state, payment.currency, plainMoney(payment.amountMinor), plainMoney(refunded.get(String(payment._id)) ?? 0), bank ? nameOf(bank.provider) : '', stamp(payment.createdAt), stamp(payment.verifiedAt)];
    }),
  };
}

async function exportRefunds(filters) {
  const refunds = await limited(Refund, { ...moneyMatch(filters), createdAt: within(filters) });
  const payments = new Map((await Payment.find({ _id: { $in: refunds.map((item) => item.paymentId) } }).select('publicId orderId').lean()).map((item) => [String(item._id), item]));
  const slugs = new Map(filters.projects.map((project) => [String(project._id), project.slug]));
  return {
    header: ['Payment ID', 'Project', 'Order', 'Status', 'Currency', 'Amount', 'Reason', 'Requested (Manila)', 'Closed (Manila)'],
    rows: refunds.map((refund) => {
      const payment = payments.get(String(refund.paymentId));
      return [payment?.publicId, slugs.get(String(refund.projectId)), payment?.orderId, refund.kind === 'reversal' ? 'reversed' : refund.state, refund.currency, plainMoney(refund.amountMinor), refund.reason, stamp(refund.createdAt), stamp(refund.closedAt)];
    }),
  };
}

async function exportBank(filters) {
  if (!filters.global) {
    throw new AppError(403, 'FORBIDDEN', 'Bank entries belong to no single project. Choose all projects.');
  }
  const accounts = await ReceivingAccount.find({ ...scope, ...(filters.provider ? { provider: filters.provider } : {}) }).lean();
  const providers = new Map(accounts.map((account) => [String(account._id), account.provider]));
  // Removed entries stay in the file, marked, so that the history is complete.
  const entries = await limited(BankTransaction, { accountId: { $in: accounts.map((account) => account._id) }, receiptAt: within(filters), ...(filters.currency ? { currency: filters.currency } : {}) });
  return {
    header: ['Bank', 'Direction', 'Currency', 'Amount', 'Bank reference', 'Explained as', 'Moved (Manila)', 'Recorded (Manila)', 'Removed (Manila)', 'Reason removed', 'Note'],
    rows: entries.map((entry) => [nameOf(providers.get(String(entry.accountId))), entry.direction, entry.currency, plainMoney(entry.amountMinor), entry.bankReference, entry.classification, stamp(entry.receiptAt), stamp(entry.createdAt), stamp(entry.voidedAt), entry.voidReason, entry.note]),
  };
}

export const EXPORTS = Object.freeze({ payments: exportPayments, refunds: exportRefunds, bank: exportBank });

/** Build one CSV file. The byte order mark makes Excel read names correctly. */
export async function buildCsv(kind, filters) {
  const { header, rows } = await EXPORTS[kind](filters);
  return { count: rows.length, text: `\uFEFF${[header, ...rows].map(csvRow).join('')}` };
}
