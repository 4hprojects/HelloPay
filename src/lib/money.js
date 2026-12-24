import { AppError } from './errors.js';
import { formatMoney } from './present.js';

/** Read an amount such as "1,099.00" into minor units without floating-point math. */
export function parseMoney(text, { min = 100, max = 10_000_000_000, currency = 'PHP' } = {}) {
  const match = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?$/.exec(String(text ?? '').trim());
  const minor = match ? Number(match[1].replaceAll(',', '') + (match[2] ?? '00')) : NaN;
  if (!Number.isSafeInteger(minor) || minor < min || minor > max) {
    throw new AppError(422, 'INVALID_AMOUNT', `Enter an amount from ${formatMoney(min, currency)} to ${formatMoney(max, currency)}.`);
  }
  return minor;
}

/** Minor units as plain text for a form field, e.g. 109900 as "1099.00". */
export const plainMoney = (minor) => formatMoney(minor, '').trim().replaceAll(',', '');
