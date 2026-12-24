const RISKY = /^[\s\u0000]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/; // eslint-disable-line no-control-regex

/** One CSV cell. Text that a spreadsheet would run as a formula gets a leading apostrophe. */
export function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  const safe = RISKY.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const csvRow = (values) => `${values.map(csvCell).join(',')}\r\n`;
