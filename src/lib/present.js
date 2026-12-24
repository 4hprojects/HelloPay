import { readFileSync, readdirSync } from 'node:fs';

const ICON_DIR = new URL('../views/icons/', import.meta.url);
const icons = new Map(
  readdirSync(ICON_DIR)
    .filter((file) => file.endsWith('.svg'))
    .map((file) => [
      file.slice(0, -4),
      readFileSync(new URL(file, ICON_DIR), 'utf8')
        .replace(/<!--.*?-->\s*/s, '')
        .replace('<svg', '<svg aria-hidden="true" focusable="false"'),
    ]),
);

export function icon(name) {
  if (!icons.has(name)) {
    throw new Error(`Unknown icon: ${name}`);
  }
  return icons.get(name);
}

/** Format integer minor units without floating-point division, e.g. "PHP 1,099.00". */
export function formatMoney(amountMinor, currency) {
  const digits = String(amountMinor).padStart(3, '0');
  const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+$)/g, ',');
  return `${currency} ${whole}.${digits.slice(-2)}`;
}

/** The same for a result that can be below zero, such as sales after refunds. */
export const signedMoney = (amountMinor, currency) => `${amountMinor < 0 ? '-' : ''}${formatMoney(Math.abs(amountMinor), currency)}`;

const dateTime = new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Manila',
});
export const formatDate = (date) => (date ? `${dateTime.format(date)} (Manila)` : 'None');

export function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  return domain ? `${name.slice(0, 1)}***@${domain}` : '***';
}

/** Display text for each payment state. "Submitted" must never read as "verified". */
export const STATE_DISPLAY = Object.freeze({
  awaiting_payment: { label: 'Awaiting payment', tone: 'pending', icon: 'clock' },
  proof_submitted: { label: 'Proof submitted', tone: 'review', icon: 'file-text' },
  processing: { label: 'Under review', tone: 'review', icon: 'search' },
  pending_manual_verification: { label: 'Under review', tone: 'review', icon: 'search' },
  review_required: { label: 'Under review', tone: 'review', icon: 'search' },
  correction_required: { label: 'Correction needed', tone: 'pending', icon: 'triangle-alert' },
  verified: { label: 'Payment verified', tone: 'success', icon: 'circle-check' },
  rejected: { label: 'Proof rejected', tone: 'error', icon: 'circle-x' },
  expired: { label: 'Expired', tone: 'expired', icon: 'timer-off' },
  cancelled: { label: 'Cancelled', tone: 'expired', icon: 'ban' },
  refund_pending: { label: 'Refund in progress', tone: 'review', icon: 'receipt-text' },
  partially_refunded: { label: 'Partly refunded', tone: 'review', icon: 'receipt-text' },
  refunded: { label: 'Refunded', tone: 'expired', icon: 'receipt-text' },
  reversed: { label: 'Reversed', tone: 'error', icon: 'circle-x' },
  disputed: { label: 'Disputed', tone: 'pending', icon: 'triangle-alert' },
});
