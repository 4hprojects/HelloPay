import { sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { CURRENCIES } from './payment.model.js';

export const MIN_AMOUNT_MINOR = 100;
export const MAX_AMOUNT_MINOR = 25_000_000; // no single payment can exceed a whole monthly bank cap
const FIELDS = ['orderId', 'description', 'amountMinor', 'currency', 'customer', 'returnUrl', 'projectId'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

/** Validate a create request. Malformed input is 400; well-formed but unacceptable input is 422. */
export function parsePaymentInput(body, project) {
  if (!isObject(body)) {
    throw new AppError(400, 'INVALID_REQUEST', 'Send a JSON object.');
  }
  const problems = Object.keys(body)
    .filter((key) => !FIELDS.includes(key))
    .map((field) => ({ field: field.slice(0, 40), problem: 'is not a known field' }));
  const check = (field, valid, problem) => {
    if (!valid) {
      problems.push({ field, problem });
    }
  };
  const customer = isObject(body.customer) ? body.customer : {};

  check('orderId', typeof body.orderId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(body.orderId), 'must be 1 to 64 letters, digits or . _ : -');
  check('description', isText(body.description, 140), 'must be 1 to 140 characters');
  check('amountMinor', Number.isSafeInteger(body.amountMinor), 'must be a whole number of minor units');
  check('currency', typeof body.currency === 'string', 'must be a currency code');
  check('customer', Object.keys(customer).every((key) => ['id', 'email'].includes(key)), 'may contain only id and email');
  check('customer.id', isText(customer.id, 64), 'must be 1 to 64 characters');
  check('customer.email', isText(customer.email, 254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email), 'must be an email address');
  check('returnUrl', isText(body.returnUrl, 1000), 'must be a URL');
  if (problems.length > 0) {
    throw new AppError(400, 'INVALID_REQUEST', 'Some fields are missing or malformed.', problems);
  }

  if (body.projectId !== undefined && body.projectId !== project.slug) {
    throw new AppError(403, 'PROJECT_MISMATCH', 'This key belongs to a different project.');
  }
  if (!CURRENCIES.includes(body.currency)) {
    throw new AppError(422, 'UNSUPPORTED_CURRENCY', `Use one of: ${CURRENCIES.join(', ')}.`);
  }
  if (body.amountMinor < MIN_AMOUNT_MINOR || body.amountMinor > MAX_AMOUNT_MINOR) {
    throw new AppError(422, 'AMOUNT_OUT_OF_RANGE', `amountMinor must be from ${MIN_AMOUNT_MINOR} to ${MAX_AMOUNT_MINOR}.`);
  }

  const input = {
    orderId: body.orderId,
    description: body.description.trim(),
    amountMinor: body.amountMinor,
    currency: body.currency,
    customer: { id: customer.id.trim(), email: customer.email.toLowerCase() },
    returnUrl: parseReturnUrl(body.returnUrl, project.allowedReturnOrigins),
  };
  // Field order is fixed above, so equal requests always hash the same.
  return { input, requestHash: sha256(JSON.stringify(input)) };
}

export function parseReturnUrl(value, allowedOrigins) {
  let url = null;
  try {
    url = new URL(value);
  } catch {
    // Reported below.
  }
  // Compare the parsed origin: prefix checks accept https://shop.example.evil.test.
  if (!url || url.username || url.password || !allowedOrigins.includes(url.origin)) {
    throw new AppError(422, 'RETURN_URL_NOT_ALLOWED', 'returnUrl must use an origin registered for this project.');
  }
  return url.href;
}

export function parseIdempotencyKey(value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(value)) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 8 to 128 visible characters.');
  }
  return value;
}
