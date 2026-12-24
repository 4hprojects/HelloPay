// Check that a request really comes from HelloPay. Copy this file into the project's server.
import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;

/**
 * `rawBody` must be the exact bytes received, before any JSON parsing.
 * `secrets` lists every secret that is valid now: two while a secret is being replaced.
 */
export function isFromHelloPay({ rawBody, headers, secrets, now = Date.now() }) {
  const timestamp = String(headers['x-hellopay-timestamp'] ?? '');
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) {
    return false;
  }
  // HelloPay sends two signatures, split by a comma, on the day a secret is replaced.
  const received = String(headers['x-hellopay-signature'] ?? '')
    .split(',')
    .slice(0, 2)
    .filter((value) => /^[0-9a-f]{64}$/.test(value))
    .map((value) => Buffer.from(value, 'hex'));
  return secrets.some((secret) => {
    const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
    return received.some((value) => timingSafeEqual(value, expected));
  });
}
