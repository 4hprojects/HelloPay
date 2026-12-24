// Deterministic checks from docs/INTELLIGENT_VALIDATION.md. They sort work for a reviewer.
// No result here, not even "low", says that money arrived.
import { formatDate, formatMoney } from '../../lib/present.js';
import { foldReference, referenceKeyOf } from './reference.js';

export const RULES_VERSION = 'rules-1';
export const SEVERITIES = Object.freeze(['low', 'medium', 'high', 'critical']);

const CLOCK_GRACE_MS = 10 * 60_000; // phone and bank clocks differ
const DAY_MS = 24 * 60 * 60_000;
const UNSURE = 80; // provisional, from fictional receipts only

export const highestSeverity = (findings) =>
  SEVERITIES[Math.max(0, ...findings.map((finding) => SEVERITIES.indexOf(finding.severity)))];

/** Findings are kept for audit, so they show only the end of a reference and the start of a name. */
const maskReference = (value) => `...${String(value).slice(-4)}`;
const maskName = (value) => String(value).split(/\s+/).map((word) => `${word.slice(0, 1)}***`).join(' ');

const letters = (name) => String(name).normalize('NFKD').toUpperCase().replace(/[^A-Z0-9* ]/g, '').split(/\s+/).filter(Boolean);

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_value, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

/** @returns 'match', 'unclear' (masked, shortened or nearly equal) or 'different' */
export function compareNames(read, expected) {
  const [a, b] = [letters(read), letters(expected)];
  if ([...a].sort().join(' ') === [...b].sort().join(' ')) {
    return 'match';
  }
  const fits = (word) => b.some((full) => full.startsWith(word.split('*')[0]));
  const shortened = a.some((word) => word.includes('*') || word.length === 1);
  if (shortened && a.every(fits)) {
    return 'unclear';
  }
  const [left, right] = [a.join(''), b.join('')];
  return right.length >= 6 && editDistance(left, right) <= 2 ? 'unclear' : 'different';
}

function checkAmount(payment, { amount }) {
  const expected = formatMoney(payment.amountMinor, payment.currency);
  if (!amount) {
    return ['medium', 'AMOUNT_UNKNOWN', `No single amount could be read. Expected ${expected}.`];
  }
  if (amount.amountMinor !== payment.amountMinor || (amount.currency && amount.currency !== payment.currency)) {
    return ['high', 'AMOUNT_DIFFERENT', `The receipt shows ${formatMoney(amount.amountMinor, amount.currency ?? '(no currency)')}. Expected ${expected}.`];
  }
  return amount.currency ? null : ['medium', 'CURRENCY_UNKNOWN', `The amount matches, but no currency could be read. Expected ${payment.currency}.`];
}

function checkRecipient(method, { recipientName, accounts }) {
  const expected = method.maskedAccount?.replace(/\D/g, '');
  const others = accounts.filter((account) => account.role !== 'sender');
  const account = !expected || !others.length ? 'unclear'
    : others.some(({ digits }) => digits.endsWith(expected)) ? 'match'
      : others.some(({ role }) => role === 'recipient') ? 'different' : 'unclear';
  const name = recipientName ? compareNames(recipientName.value, method.payeeName) : 'unclear';
  if (account === 'different') {
    return ['high', 'ACCOUNT_DIFFERENT', `The receipt shows a receiving account ending ${others.find(({ role }) => role === 'recipient').digits}. Expected ${expected}.`];
  }
  if (name === 'different') {
    return [account === 'match' ? 'medium' : 'high', 'NAME_DIFFERENT', `The receipt names ${maskName(recipientName.value)}. Expected ${maskName(method.payeeName)}.${account === 'match' ? ' The account number matches.' : ''}`];
  }
  return account === 'match' || name === 'match' ? null : ['medium', 'RECIPIENT_UNKNOWN', 'The receiving name or account could not be confirmed from the receipt.'];
}

function checkTime(payment, proof, { receipt }) {
  if (!receipt) {
    return ['medium', 'TIME_UNKNOWN', 'No clear date could be read.'];
  }
  const from = new Date(receipt.at).getTime();
  const to = receipt.dayOnly ? from + DAY_MS - 1 : from;
  const shown = formatDate(new Date(receipt.at));
  if (to < payment.qrShownAt.getTime() - CLOCK_GRACE_MS) {
    return ['high', 'PAID_BEFORE_CHECKOUT', `The receipt is dated ${shown}, before this checkout showed a QR code.`];
  }
  if (from > proof.createdAt.getTime() + CLOCK_GRACE_MS) {
    return ['high', 'DATED_IN_FUTURE', `The receipt is dated ${shown}, after the customer sent it.`];
  }
  return from > payment.expiresAt.getTime() + CLOCK_GRACE_MS ? ['medium', 'PAID_LATE', `The receipt is dated ${shown}, after the time to pay ended.`] : null;
}

function checkStatus({ status }) {
  if (status === 'success') {
    return null;
  }
  return status
    ? ['high', 'NOT_COMPLETED', `The receipt says the transfer ${status === 'failed' ? 'failed' : 'was not finished'}.`]
    : ['medium', 'STATUS_UNKNOWN', 'The receipt does not clearly say that the transfer was completed.'];
}

function checkReading(proof, { amount, reference, receipt }) {
  const findings = [];
  const unsure = Object.entries({ amount, reference, date: receipt }).filter(([, field]) => field && field.confidence < UNSURE).map(([name]) => name);
  if (unsure.length) {
    findings.push(['medium', 'UNSURE_READING', `The software is unsure about: ${unsure.join(', ')}. Compare with the image.`]);
  }
  if (!reference) {
    findings.push(['medium', 'REFERENCE_UNKNOWN', 'No reference could be read. Compare the typed one with the image.']);
  } else if (referenceKeyOf(reference.value) !== referenceKeyOf(proof.inputReference)) {
    const [read, typed] = [foldReference(reference.value), foldReference(proof.inputReference) ?? ''];
    const pair = `Typed ${maskReference(proof.inputReference)}, read ${maskReference(reference.value)}`;
    if (read === typed) {
      findings.push(['medium', 'REFERENCE_LOOKALIKE', `${pair}. They differ only in characters that look alike.`]);
    } else if (Math.min(read.length, typed.length) >= 6 && (read.includes(typed) || typed.includes(read))) {
      findings.push(['medium', 'REFERENCE_PARTIAL', `${pair}. One is part of the other.`]);
    } else {
      findings.push(['high', 'REFERENCE_DIFFERENT', `${pair}. The references are different.`]);
    }
  }
  return findings;
}

function checkLedger(payment, ledger) {
  const usedElsewhere = ledger.byReference.filter((credit) => credit.usedBy && !credit.usedBy.equals(payment._id));
  if (usedElsewhere.length) {
    return ['critical', 'CREDIT_ALREADY_USED', 'The bank credit with this reference is already matched to another payment. Do not approve this one with it.'];
  }
  if (ledger.own) {
    return ['low', 'CREDIT_MATCHED', 'A recorded bank credit is matched to this payment.'];
  }
  const free = ledger.byReference.filter((credit) => !credit.usedBy);
  if (free.some((credit) => credit.amountMinor !== payment.amountMinor)) {
    return ['high', 'CREDIT_AMOUNT_DIFFERENT', `The bank credit with this reference is ${formatMoney(free.find((credit) => credit.amountMinor !== payment.amountMinor).amountMinor, payment.currency)}. Expected ${formatMoney(payment.amountMinor, payment.currency)}.`];
  }
  if (free.length) {
    return ['low', 'CREDIT_FOUND', 'A bank credit with this reference and amount is recorded, but not matched yet.'];
  }
  if (ledger.sameAmount === 0) {
    return ['medium', 'NO_CREDIT', 'No bank credit for this payment is recorded.'];
  }
  return ['medium', 'CREDIT_UNCLEAR', `${ledger.sameAmount} unexplained bank ${ledger.sameAmount === 1 ? 'credit has' : 'credits have'} this amount. The amount alone does not show who paid.`];
}

const listed = (ids) => ids.slice(0, 5).join(', ') + (ids.length > 5 ? ` and ${ids.length - 5} more` : '');

function checkDuplicates({ sameImage, sameReference, sameDetails }) {
  const findings = [];
  const near = sameReference.filter((item) => item.sameProvider).map((item) => item.publicId);
  const far = sameReference.filter((item) => !item.sameProvider).map((item) => item.publicId);
  if (near.length) {
    findings.push(['VAL05', 'high', 'REFERENCE_REUSED', `The same reference was sent for ${listed(near)}.`]);
  }
  if (far.length) {
    findings.push(['VAL05', 'medium', 'REFERENCE_REUSED_OTHER_BANK', `The same reference was sent for ${listed(far)}, to another bank. Two banks can use the same number.`]);
  }
  if (sameImage.length) {
    findings.push(['VAL06', 'high', 'IMAGE_REUSED', `The same image was sent for ${listed(sameImage)}.`]);
  }
  if (sameDetails.length) {
    findings.push(['VAL07', 'medium', 'DETAILS_REPEATED', `The same amount and time appear on the receipt for ${listed(sameDetails)}. This can happen by chance.`]);
  }
  return findings;
}

/** Run every rule. Pure: all records are passed in. `ledger` is null for methods without a bank account. */
export function evaluate({ payment, method, proof, parsed, readable, duplicates, ledger }) {
  const findings = checkDuplicates(duplicates);
  const add = (rule, result) => result && findings.push([rule, ...result]);
  if (readable) {
    add('VAL01', checkAmount(payment, parsed));
    add('VAL02', checkRecipient(method, parsed));
    add('VAL03', checkTime(payment, proof, parsed));
    add('VAL04', checkStatus(parsed));
    checkReading(proof, parsed).forEach((result) => add('VAL08', result));
  } else {
    add('VAL08', ['medium', 'NOT_READABLE', 'The receipt could not be read. Check every detail yourself.']);
  }
  add('VAL09', ledger && checkLedger(payment, ledger));
  return findings
    .map(([rule, severity, code, message]) => ({ rule, severity, code, message }))
    .sort((a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity));
}
