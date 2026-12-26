// Month end: keep a fixed copy of a finished month, and show when the records changed after that.
import { config } from '../../config/index.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey } from '../../lib/errors.js';
import { writeAudit } from '../audit/audit.js';
import { BankTransaction, BankUsagePeriod, ReceivingAccount } from '../capacity/capacity.model.js';
import { nextPeriodStart, periodKeyOf, periodStart, toManilaInput } from '../capacity/period.js';
import { ADAPTERS } from '../providers/providers.js';
import { MonthClosing } from './month.model.js';
import { buildReport, readFilters } from './report.service.js';

const scope = { environment: config.environment };
const LISTED_MONTHS = 24;
const EVERYTHING = { roles: [{ role: 'super_admin' }] }; // a closing always covers all projects and banks
const refuse = (status, code, message) => new AppError(status, code, message);
const lastMoment = (month) => new Date(nextPeriodStart(month) - 1);

export const isMonth = (value) => typeof value === 'string' && /^20\d{2}-(0[1-9]|1[0-2])$/.test(value);

/** The month's totals from the live records. */
async function monthTotals(month, accounts) {
  const report = await buildReport(await readFilters({ from: `${month}-01`, to: toManilaInput(lastMoment(month)).slice(0, 10) }, EVERYTHING));
  const banks = new Map();
  for (const { bank, currency, inCount, inMinor, outCount, outMinor } of report.bank.days) {
    const total = banks.get(bank) ?? { bank, currency, inCount: 0, inMinor: 0, outCount: 0, outMinor: 0, checkedThrough: accounts.find((account) => ADAPTERS[account.provider].name === bank)?.reconciledThrough ?? null };
    total.inCount += inCount;
    total.inMinor += inMinor;
    total.outCount += outCount;
    total.outMinor += outMinor;
    banks.set(bank, total);
  }
  const [unexplained] = await BankTransaction.aggregate([
    { $match: { accountId: { $in: accounts.map((account) => account._id) }, periodKey: month, direction: 'in', classification: 'unknown', voidedAt: null } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$amountMinor' } } },
  ]);
  return {
    sales: report.rows,
    banks: [...banks.values()].sort((a, b) => a.bank.localeCompare(b.bank)),
    unexplainedCount: unexplained?.count ?? 0,
    unexplainedMinor: unexplained?.total ?? 0,
  };
}

/** Compare only money and counts: a project that was renamed later is no difference. */
const fingerprint = ({ sales, banks }) => JSON.stringify([
  sales.map((row) => [String(row.projectId), row.bank, row.currency, row.count, row.verifiedMinor, row.refundedMinor].join(' ')).sort(),
  banks.map((row) => [row.bank, row.currency, row.inCount, row.inMinor, row.outCount, row.outMinor].join(' ')).sort(),
]);

/** Banks that still need a check up to the end of the month. A bank without any entry or check is not in use. */
async function uncheckedBanks(month, accounts) {
  const active = await BankUsagePeriod.distinct('accountId', { accountId: { $in: accounts.map((account) => account._id) }, $or: [{ grossMinor: { $gt: 0 } }, { outgoingMinor: { $gt: 0 } }] });
  return accounts
    .filter((account) => account.reconciledThrough || active.some((id) => id.equals(account._id)))
    .filter((account) => account.needsCheck || !account.reconciledThrough || account.reconciledThrough < lastMoment(month))
    .map((account) => ADAPTERS[account.provider].name);
}

export const closingsOf = (month) => MonthClosing.find({ ...scope, month }).sort({ revision: -1 }).lean();

/** Finished months with any record, newest first, and whether each one is closed and still the same. */
export async function listMonths(now = new Date()) {
  const accounts = await ReceivingAccount.find(scope).lean();
  const active = await BankUsagePeriod.distinct('periodKey', { accountId: { $in: accounts.map((account) => account._id) }, $or: [{ grossMinor: { $gt: 0 } }, { outgoingMinor: { $gt: 0 } }] });
  const closed = await MonthClosing.distinct('month', scope);
  const months = [...new Set([...active, ...closed])].filter((month) => month < periodKeyOf(now)).sort().reverse().slice(0, LISTED_MONTHS);
  const list = [];
  for (const month of months) {
    const [closing] = await closingsOf(month);
    list.push({
      month,
      closing: closing ?? null,
      changed: Boolean(closing) && fingerprint(closing) !== fingerprint(await monthTotals(month, accounts)),
      unchecked: await uncheckedBanks(month, accounts),
    });
  }
  return list;
}

/** Store the month's totals. Nothing is locked: a later correction stays possible and shows as a change. */
export async function closeMonth(month, { note }, actor, now = new Date()) {
  if (!isMonth(month) || nextPeriodStart(month) > now) {
    throw refuse(422, 'MONTH_NOT_FINISHED', 'Only a month that has ended can be closed.');
  }
  const text = String(note ?? '').trim();
  if (text.length > 500) {
    throw refuse(422, 'INVALID_TEXT', 'The note can be at most 500 characters.');
  }
  const accounts = await ReceivingAccount.find(scope).lean();
  const unchecked = await uncheckedBanks(month, accounts);
  if (unchecked.length > 0) {
    throw refuse(409, 'BANK_NOT_CHECKED', `First check ${unchecked.join(' and ')} up to 11:59 PM on the last day of ${month}.`);
  }
  const totals = await monthTotals(month, accounts);
  const [previous] = await closingsOf(month);
  if (previous && fingerprint(previous) === fingerprint(totals)) {
    throw refuse(409, 'ALREADY_CLOSED', `${month} is already closed, and nothing changed since then.`);
  }
  if (previous && text.length < 10) {
    throw refuse(422, 'REASON_REQUIRED', 'The numbers changed since the last closing. Say why: 10 to 500 characters.');
  }
  try {
    return await withTransaction(async (session) => {
      // Every new or removed bank entry also writes its account, so an unchanged account means unchanged totals.
      for (const account of accounts) {
        const same = await ReceivingAccount.updateOne({ _id: account._id, updatedAt: account.updatedAt }, { $set: { updatedAt: new Date() } }, { session });
        if (same.matchedCount !== 1) {
          throw refuse(409, 'JUST_CHANGED', 'A bank entry was changed at the same moment. Try again.');
        }
      }
      const [closing] = await MonthClosing.create([{ month, revision: (previous?.revision ?? 0) + 1, closedBy: actor.actorId, note: text || null, ...totals }], { session });
      await writeAudit(
        { ...actor, action: 'month.close', entityType: 'month', entityId: month, after: { revision: closing.revision, banks: totals.banks.map(({ bank, inMinor, outMinor }) => ({ bank, inMinor, outMinor })), unexplained: totals.unexplainedCount }, reason: text || undefined },
        session,
      );
      return closing;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw refuse(409, 'JUST_CHANGED', 'Another person closed this month at the same moment.');
    }
    throw error;
  }
}

/** Bank entries of a closed month that were added or removed after its first closing. */
export async function changesAfterClosing(month, closings) {
  if (closings.length === 0) {
    return [];
  }
  const after = { $gt: closings.at(-1).createdAt };
  const accounts = await ReceivingAccount.find(scope).lean();
  const entries = await BankTransaction.find({ accountId: { $in: accounts.map((account) => account._id) }, receiptAt: { $gte: periodStart(month), $lt: nextPeriodStart(month) }, $or: [{ createdAt: after }, { voidedAt: after }] }).sort({ _id: 1 }).limit(100).lean();
  return entries.map((entry) => ({ ...entry, bank: ADAPTERS[accounts.find((account) => account._id.equals(entry.accountId)).provider].name }));
}
