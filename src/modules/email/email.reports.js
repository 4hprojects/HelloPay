// Receives signed delivery reports from the email provider (Svix signatures, as Resend uses).
import express from 'express';
import { safeEqual } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { applyReport } from './email.service.js';
import { mockEventSecret, signEvent } from './mock-provider.js';

const TOLERANCE_S = 300;

export function isSigned(secret, headers, body, now = new Date()) {
  const [id, timestamp, signatures] = ['svix-id', 'svix-timestamp', 'svix-signature'].map((name) => String(headers[name] ?? ''));
  if (!/^[\w.-]{1,200}$/.test(id) || !/^\d{1,12}$/.test(timestamp) || Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_S) {
    return false;
  }
  const expected = signEvent(secret, id, timestamp, body);
  return signatures.split(' ').some((signature) => safeEqual(signature, expected));
}

export function createEmailReportRouter(limiters) {
  const router = express.Router();
  router.post('/email', limiters.emailReports, express.raw({ type: () => true, limit: '100kb' }), async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!isSigned(mockEventSecret(), req.headers, body)) {
      throw new AppError(401, 'BAD_SIGNATURE', 'The signature is not valid.');
    }
    let report;
    try {
      report = JSON.parse(body);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
    }
    await applyReport(req.headers['svix-id'], report ?? {});
    res.status(204).end();
  });
  return router;
}
