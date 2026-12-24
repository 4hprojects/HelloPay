// A pretend Resend account. No email leaves this machine. It copies the documented behaviour that
// matters here: usage shared by the whole account, days in UTC, idempotency keys kept for 24 hours,
// and the same error names. Real sending needs a separate owner release.
import { createHmac, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { keyedHash, sha256 } from '../../lib/crypto.js';

const HOUR = 3_600_000;
const schema = new mongoose.Schema(
  { _id: String, key: { type: String, default: null }, bodyHash: String, count: { type: Number, default: 1 }, at: { type: Date, required: true } },
  { collection: 'mock_provider_emails', versionKey: false },
);
schema.index({ key: 1, at: -1 });
schema.index({ at: 1 });
export const MockSend = mongoose.model('MockSend', schema);

/** The signing secret of the pretend account, derived so that nothing needs to be set up. */
export const mockEventSecret = () => `whsec_${Buffer.from(keyedHash('mock-email-events'), 'hex').toString('base64')}`;

export function signEvent(secret, id, timestamp, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

export const providerError = (status, name) => Object.assign(new Error(name), { status, name });

const dayStart = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const monthStart = (now, offset = 0) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));

/** `enforce: false` lets a test see an overrun that the real provider would refuse. */
export function createMockProvider({ daily = 100, monthly = 3000, enforce = true, report = false } = {}) {
  const usedSince = async (start) => (await MockSend.aggregate([{ $match: { at: { $gte: start } } }, { $group: { _id: null, used: { $sum: '$count' } } }]))[0]?.used ?? 0;

  const sendReport = async (message, id, now) => {
    const outcome = message.to.startsWith('bounced') ? 'bounced' : 'delivered';
    const body = JSON.stringify({ type: `email.${outcome}`, created_at: now.toISOString(), data: { email_id: id, tags: message.tags } });
    const eventId = `msg_${randomUUID()}`;
    const timestamp = String(Math.floor(now.getTime() / 1000));
    await fetch(`${config.baseUrl}/webhooks/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'svix-id': eventId, 'svix-timestamp': timestamp, 'svix-signature': signEvent(mockEventSecret(), eventId, timestamp, body) },
      body,
      signal: AbortSignal.timeout(5000),
    }).catch(() => {}); // the app is not running: the email stays "accepted"
  };

  return {
    async usage(now = new Date()) {
      const [day, month] = await Promise.all([usedSince(dayStart(now)), usedSince(monthStart(now))]);
      return {
        emails: {
          daily: { used: day, limit: daily, resets_at: new Date(dayStart(now).getTime() + 24 * HOUR).toISOString() },
          monthly: { used: month, limit: monthly, resets_at: monthStart(now, 1).toISOString() },
        },
      };
    },

    async send(message, now = new Date()) {
      const { idempotencyKey, ...body } = message;
      const bodyHash = sha256(JSON.stringify(body));
      const earlier = await MockSend.findOne({ key: idempotencyKey, at: { $gt: new Date(now.getTime() - 24 * HOUR) } });
      if (earlier) {
        if (earlier.bodyHash !== bodyHash) {
          throw providerError(409, 'invalid_idempotent_request');
        }
        return { id: earlier._id };
      }
      if (enforce && (await usedSince(monthStart(now))) >= monthly) {
        throw providerError(429, 'monthly_quota_exceeded');
      }
      if (enforce && (await usedSince(dayStart(now))) >= daily) {
        throw providerError(429, 'daily_quota_exceeded');
      }
      const { _id } = await MockSend.create({ _id: randomUUID(), key: idempotencyKey, bodyHash, at: now });
      if (report) {
        setTimeout(() => sendReport(message, _id, new Date()), 500).unref();
      }
      return { id: _id };
    },
  };
}
