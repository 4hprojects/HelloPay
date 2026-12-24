// Bank months follow the calendar in Asia/Manila, which is always UTC+8.
const OFFSET_MS = 8 * 60 * 60_000;

/** "2026-12" for the Manila month that contains `date`. */
export const periodKeyOf = (date) => new Date(date.getTime() + OFFSET_MS).toISOString().slice(0, 7);

export const periodStart = (key) => new Date(`${key}-01T00:00:00+08:00`);

/** Read a datetime-local value such as "2026-12-24T18:30" as Manila time, or return null. */
export function parseManilaTime(text) {
  const value = String(text ?? '');
  const date = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? new Date(`${value}:00+08:00`) : null;
  // Reject dates that JavaScript would roll over, such as 31 February.
  return date && !Number.isNaN(date.getTime()) && toManilaInput(date) === value ? date : null;
}

export const toManilaInput = (date) => new Date(date.getTime() + OFFSET_MS).toISOString().slice(0, 16);

/** First moment of the month after `key`. */
export function nextPeriodStart(key) {
  const [year, month] = key.split('-').map(Number);
  return periodStart(month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`);
}
