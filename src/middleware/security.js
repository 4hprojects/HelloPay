import { randomBytes } from 'node:crypto';
import helmet from 'helmet';
import { config } from '../config/index.js';
import { randomToken, safeEqual } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export function correlationId(req, res, next) {
  req.correlationId = randomBytes(8).toString('hex');
  res.setHeader('X-Correlation-Id', req.correlationId);
  next();
}

export const securityHeaders = helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
      formAction: ["'self'"],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
  // Checkout URLs contain a token, so they must never reach another origin.
  referrerPolicy: { policy: 'same-origin' },
  strictTransportSecurity: config.secureCookies ? { maxAge: 31_536_000 } : false,
});

/** Log the route pattern, never the URL: checkout paths contain a secret token. */
export function requestLog(req, res, next) {
  const started = performance.now();
  res.on('finish', () => {
    logger.info('request', {
      method: req.method,
      route: req.route ? `${req.baseUrl.replace(/\/checkout\/[^/]+/, '/checkout/:token')}${req.route.path}` : 'unmatched',
      status: res.statusCode,
      ms: Math.round(performance.now() - started),
      correlationId: req.correlationId,
    });
  });
  next();
}

export function noStore(_req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Synchronizer-token CSRF protection for cookie sessions. */
export function csrf(req, res, next) {
  req.session.csrfToken ??= randomToken();
  res.locals.csrfToken = req.session.csrfToken;
  if (!SAFE_METHODS.has(req.method) && !safeEqual(req.session.csrfToken, req.body?._csrf)) {
    throw new AppError(403, 'CSRF', 'This page has expired. Go back, refresh and try again.');
  }
  next();
}

/** Checkout has no cookie to forge, but still refuse posts that other sites start. */
export function sameOrigin(req, _res, next) {
  const site = req.get('sec-fetch-site');
  if (!SAFE_METHODS.has(req.method) && site && site !== 'same-origin') {
    throw new AppError(403, 'CROSS_ORIGIN', 'This request did not come from the checkout page.');
  }
  next();
}
