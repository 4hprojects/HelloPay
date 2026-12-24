// Turns the text read from a receipt into fields. It never sees the expected payment,
// so it cannot be steered by it. Anything unclear stays null, with a warning.
// The labels are generic: no real bank or e-wallet layout has been tested yet.
export const PARSER_VERSION = 'parser-1';

const LABELS = [
  ['sender', /^(?:sent from|paid from|from|sender(?: name)?|source(?: account)?|mula(?: kay| sa)?|galing(?: kay| sa)?)(?![a-z])/i],
  ['recipient', /^(?:paid to|sent to|send to|transferred to|transfer to|recipient(?: name)?|receiver(?: name)?|beneficiary(?: name)?|payee(?: name)?|merchant(?: name)?|ipinadala kay|para kay|to)(?![a-z])/i],
  ['fee', /^(?:transfer fee|service fee|transaction fee|convenience fee|fees?|service charge|charges?)(?![a-z])/i],
  ['balance', /^(?:available balance|new balance|remaining balance|balance|daily limit|remaining limit|cashback|discount)(?![a-z])/i],
  ['total', /^(?:total(?: amount)?(?: sent| paid)?|kabuuan)(?![a-z])/i],
  ['amount', /^(?:amount(?: sent| paid| transferred)?|halaga|you sent|you paid)(?![a-z])/i],
  ['trace', /^(?:trace|instapay trace|invoice)(?: (?:no|number|id))?(?![a-z])/i],
  ['reference', /^(?:(?:transaction )?ref(?:erence)?\.?(?: (?:no|number|id|code))?|transaction (?:no|number|id)|txn (?:no|id)|confirmation (?:no|number|code)|numero ng transaksyon)(?![a-z])/i],
  ['account', /^(?:account(?: (?:no|number))?|acct(?: (?:no|number))?)(?![a-z])/i],
  ['date', /^(?:date(?: and time| & time)?|time|petsa|oras)(?![a-z])/i],
];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DATES = [
  { pattern: new RegExp(`\\b${MONTH} (\\d{1,2}),? (\\d{4})\\b`, 'gi'), read: ([, month, day, year]) => [year, MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1, day] },
  { pattern: new RegExp(`\\b(\\d{1,2}) ${MONTH},? (\\d{4})\\b`, 'gi'), read: ([, day, month, year]) => [year, MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1, day] },
  { pattern: /\b(\d{4})-(\d{2})-(\d{2})\b/g, read: ([, year, month, day]) => [year, month, day] },
  { pattern: /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g, read: ([, a, b, year]) => (a === b || Number(b) > 12 ? [year, a, b] : Number(a) > 12 ? [year, b, a] : 'ambiguous') },
];
const TIME = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?m\b\.?)?/gi;
const MONEY = /(?<![\w.,*])(-\s?)?(PHP|P|₱|USD|US\$|\$|£)?\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?(?![\w*]|[.,]\d)/gi;
const CURRENCY = { PHP: 'PHP', P: 'PHP', '₱': 'PHP', USD: 'USD', US$: 'USD' };

const FAILED = /\b(?:failed|unsuccessful|declined|rejected|cancelled|canceled|reversed|not completed|hindi (?:natuloy|nagtagumpay))\b/i;
const PENDING = /\b(?:pending|processing|in progress|scheduled|on hold)\b/i;
const SUCCESS = /\b(?:success|successful|successfully|completed|sent|received|matagumpay)\b/i;
const MAX_LINE = 300; // no receipt line is this long, and pattern matching slows down sharply on long ones
const MAX_STATUS_WORDS = 6; // longer lines are help text, such as "If your transfer failed, contact us"

function readLines(lines) {
  const items = lines.map((line) => {
    const text = line.text.trim().slice(0, MAX_LINE);
    for (const [label, pattern] of LABELS) {
      const match = pattern.exec(text);
      if (match) {
        return { ...line, text, label, value: text.slice(match[0].length).replace(/^[\s:.]+/, '') };
      }
    }
    return { ...line, text, label: null, value: text };
  });
  // Stacked layouts put the value on the line under its label.
  return items.map((item, index) => {
    const next = items[index + 1];
    if (item.label && !item.value && next && !next.label) {
      next.taken = true;
      return { ...item, value: next.text, words: next.words, confidence: next.confidence };
    }
    return item;
  }).filter((_item, index) => !items[index].taken);
}

/** The least certain word in `value`. A field is only as good as its worst part. */
function confidenceIn(item, value) {
  const parts = value.split(/\s+/);
  const words = (item.words ?? []).filter((word) => parts.some((part) => part === word.text || part.includes(word.text)));
  return Math.min(...(words.length ? words.map((word) => word.confidence) : [item.confidence]));
}
const distinct = (values) => [...new Set(values)];

function readAmount(items, warnings) {
  const found = [];
  for (const item of items) {
    if (['fee', 'balance', 'reference', 'trace', 'account', 'date'].includes(item.label)) {
      continue;
    }
    for (const match of item.value.matchAll(MONEY)) {
      const [raw, , sign, whole, cents] = match;
      // A bare whole number could be anything, so it needs a currency or centavos.
      if (!sign && !cents) {
        continue;
      }
      const amountMinor = Number(whole.replaceAll(',', '') + (cents?.slice(1) ?? '00'));
      if (Number.isSafeInteger(amountMinor) && amountMinor > 0) {
        found.push({ amountMinor, currency: CURRENCY[sign?.toUpperCase()] ?? null, label: item.label, confidence: confidenceIn(item, raw.trim()) });
      }
    }
  }
  if (!found.length) {
    warnings.push('AMOUNT_NOT_FOUND');
    return null;
  }
  // With several amounts, only the one labelled "Amount" says what was sent: a total may include a fee.
  const labelled = found.filter((item) => item.label === 'amount');
  const pool = distinct(found.map((item) => item.amountMinor)).length > 1 && labelled.length ? labelled : found;
  if (distinct(pool.map((item) => item.amountMinor)).length > 1) {
    warnings.push('AMOUNT_AMBIGUOUS');
    return null;
  }
  const { amountMinor } = pool[0];
  const same = found.filter((item) => item.amountMinor === amountMinor);
  const currencies = distinct(same.map((item) => item.currency).filter(Boolean));
  if (currencies.length !== 1) {
    warnings.push('CURRENCY_UNCLEAR');
  }
  return { amountMinor, currency: currencies.length === 1 ? currencies[0] : null, confidence: Math.max(...same.map((item) => item.confidence)) };
}

/** Read every calendar date and clock time in a text. */
function readClock(text) {
  const dates = [];
  let rest = text;
  for (const { pattern, read } of DATES) {
    for (const match of rest.matchAll(pattern)) {
      const parts = read(match);
      dates.push(parts === 'ambiguous' ? parts : parts.map(Number));
    }
    rest = rest.replace(pattern, ' ');
  }
  const times = [...rest.matchAll(TIME)].map(([, hour, minute, second, half]) => {
    const hours = half ? (Number(hour) % 12) + (half.toLowerCase() === 'p' ? 12 : 0) : Number(hour);
    const valid = hours < 24 && Number(minute) < 60 && Number(second ?? 0) < 60 && (!half || (Number(hour) >= 1 && Number(hour) <= 12));
    return valid ? [hours, Number(minute), Number(second ?? 0)] : null;
  }).filter(Boolean);
  return { dates, times, rest: rest.replace(TIME, ' ') };
}

function readReceiptTime(items, warnings) {
  const read = items.map((item) => ({ item, ...readClock(item.value) }));
  const dates = distinct(read.flatMap((entry) => entry.dates.map(String)));
  if (dates.length !== 1 || dates[0] === 'ambiguous') {
    warnings.push(dates.length === 0 ? 'DATE_NOT_FOUND' : 'DATE_AMBIGUOUS');
    return null;
  }
  const [year, month, day] = dates[0].split(',').map(Number);
  const times = distinct(read.flatMap((entry) => entry.times.map(String)));
  const zone = items.map((item) => /\b(?:UTC|GMT)\b(?:\s*([+-]\d{1,2}))?/i.exec(item.text)).find(Boolean);
  if (zone && Number(zone[1] ?? 0) !== 8) {
    warnings.push('TIME_ZONE_UNSUPPORTED');
    return null;
  }
  const pad = (number) => String(number).padStart(2, '0');
  const [hour, minute, second] = times.length === 1 ? times[0].split(',').map(Number) : [0, 0, 0];
  const isoDay = `${year}-${pad(month)}-${pad(day)}`;
  const at = new Date(`${isoDay}T${pad(hour)}:${pad(minute)}:${pad(second)}+08:00`);
  // Reject dates that do not exist, such as 31 February.
  if (Number.isNaN(at.getTime()) || new Date(`${isoDay}T00:00:00Z`).toISOString().slice(0, 10) !== isoDay) {
    warnings.push('DATE_INVALID');
    return null;
  }
  if (times.length !== 1) {
    warnings.push('TIME_UNCLEAR');
  }
  const source = read.find((entry) => entry.dates.length);
  return { at: at.toISOString(), dayOnly: times.length !== 1, timeZone: zone ? 'stated +08:00' : 'assumed Asia/Manila', confidence: confidenceIn(source.item, source.item.value) };
}

function readReference(items, warnings) {
  const found = [];
  for (const item of items.filter(({ label }) => label === 'reference')) {
    // Some layouts print the date after the reference on the same line.
    const value = readClock(item.value).rest.trim();
    const match = /^[A-Z0-9][A-Z0-9 -]*[A-Z0-9]/i.exec(value)?.[0].trim();
    if (match && /\d/.test(match) && match.replace(/[^A-Z0-9]/gi, '').length >= 6) {
      found.push({ value: match, confidence: confidenceIn(item, match) });
    }
  }
  const values = distinct(found.map((item) => item.value));
  if (values.length !== 1) {
    warnings.push(values.length ? 'REFERENCE_AMBIGUOUS' : 'REFERENCE_NOT_FOUND');
    return null;
  }
  return found[0];
}

const ACCOUNT = /(?:[*xX•·][*xX•·.\s-]*)(\d{3,4})(?!\d)|(?<!\d)(?:\d[\s-]?){6,16}(\d{4})(?!\d)/;

function readParties(items, warnings) {
  const parties = { recipientName: null, accounts: [] };
  const names = [];
  let role = null;
  for (const item of items) {
    if (['sender', 'recipient'].includes(item.label)) {
      role = item.label;
    } else if (item.label !== 'account' && item.label !== null) {
      role = null;
    }
    if (!['sender', 'recipient', 'account', null].includes(item.label)) {
      continue;
    }
    const match = ACCOUNT.exec(item.value);
    if (match && (item.label || /[*•·]/.test(item.value))) {
      parties.accounts.push({ digits: match[1] ?? match[2], role: item.label === null ? null : role, confidence: confidenceIn(item, match[0].trim()) });
    }
    if (item.label === 'recipient') {
      const name = item.value.replace(ACCOUNT, '').replace(/[+\s-]+$/, '').trim();
      if (/\p{L}{2}/u.test(name)) {
        names.push({ value: name, confidence: confidenceIn(item, name) });
      }
    }
  }
  if (distinct(names.map((name) => name.value)).length === 1) {
    parties.recipientName = names[0];
  } else {
    warnings.push(names.length ? 'RECIPIENT_AMBIGUOUS' : 'RECIPIENT_NOT_FOUND');
  }
  return parties;
}

function readStatus(lines, warnings) {
  const short = lines.map((line) => line.text.slice(0, MAX_LINE)).filter((text) => text.split(/\s+/).length <= MAX_STATUS_WORDS);
  const says = (pattern) => short.some((text) => pattern.test(text));
  const status = says(FAILED) ? 'failed' : says(PENDING) ? 'pending' : says(SUCCESS) ? 'success' : null;
  if (!status) {
    warnings.push('STATUS_NOT_FOUND');
  }
  return status;
}

/** @param lines OCR lines: `{ text, confidence, words: [{ text, confidence }] }` */
export function parseReceipt(lines) {
  const warnings = [];
  const items = readLines(lines);
  return {
    version: PARSER_VERSION,
    amount: readAmount(items, warnings),
    reference: readReference(items, warnings),
    receipt: readReceiptTime(items, warnings),
    ...readParties(items, warnings),
    status: readStatus(lines, warnings),
    warnings,
  };
}

/** What an unreadable receipt gives: nothing, rather than guesses. */
export const nothingRead = () => ({
  version: PARSER_VERSION,
  amount: null,
  reference: null,
  receipt: null,
  recipientName: null,
  accounts: [],
  status: null,
  warnings: ['NOT_READABLE'],
});
