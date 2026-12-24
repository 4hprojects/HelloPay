import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import express from 'express';
import mongoose from 'mongoose';
import { config } from './config/index.js';
import { AppError, notFound } from './lib/errors.js';
import { logger } from './lib/logger.js';
import * as emailDisplay from './lib/email-display.js';
import * as present from './lib/present.js';
import { createLimiters } from './middleware/rate-limit.js';
import { correlationId, noStore, requestLog, securityHeaders } from './middleware/security.js';
import { createAdminRouter } from './modules/auth/admin.routes.js';
import { createCheckoutRouter } from './modules/checkout/checkout.routes.js';
import { createEmailReportRouter } from './modules/email/email.reports.js';
import { createApiRouter } from './modules/payments/api.routes.js';

const local = (path) => fileURLToPath(new URL(path, import.meta.url));

function normalizeError(error) {
  if (error instanceof AppError) {
    return error;
  }
  if (error?.cause instanceof AppError) {
    return error.cause; // the rate limit store wraps our error
  }
  if (error?.type === 'entity.parse.failed') {
    return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
  if (error?.type === 'entity.too.large') {
    return new AppError(413, 'BODY_TOO_LARGE', 'The request body is too large.');
  }
  if (error instanceof URIError) {
    return new AppError(400, 'INVALID_URL', 'The address is not valid.');
  }
  return null;
}

export function createApp({ redis = null } = {}) {
  const app = express();
  const limiters = createLimiters(redis);

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');
  app.engine('ejs', ejs.renderFile);
  app.set('view engine', 'ejs');
  app.set('views', local('./views'));
  app.locals = Object.assign(app.locals, present, emailDisplay, { environment: config.environment, user: null });

  app.use(correlationId, requestLog, securityHeaders);
  app.use('/assets', express.static(local('./public'), { index: false, maxAge: '1h' }));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req, res) => {
    const checks = await Promise.allSettled([
      mongoose.connection.db.admin().ping({ timeoutMS: 2000 }),
      redis ? redis.ping() : Promise.resolve(),
    ]);
    const ready = checks.every((check) => check.status === 'fulfilled');
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' });
  });

  app.use('/api/v1', noStore, createApiRouter(limiters));
  app.use('/checkout/:token', createCheckoutRouter(limiters));
  app.use('/webhooks', noStore, createEmailReportRouter(limiters));
  app.use('/admin', createAdminRouter(limiters));
  app.get('/', (_req, res) => {
    res.render('home', { title: 'HelloPay' });
  });

  app.use((_req, _res, next) => next(notFound('This page does not exist.')));

  app.use((error, req, res, _next) => {
    const known = normalizeError(error);
    if (!known) {
      logger.error('unhandled error', {
        correlationId: req.correlationId,
        name: error?.name,
        stack: error?.stack,
      });
    }
    const failure = known ?? new AppError(500, 'INTERNAL', 'Something went wrong. Try again shortly.');
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(failure.status);
    if (req.path.startsWith('/api/')) {
      res.json({
        error: {
          code: failure.code,
          message: failure.message,
          ...(failure.details ? { details: failure.details } : {}),
          correlationId: req.correlationId,
        },
      });
      return;
    }
    res.render('error', { title: 'HelloPay', failure, correlationId: req.correlationId });
  });

  return app;
}
