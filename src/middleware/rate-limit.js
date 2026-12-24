import { rateLimit } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { sha256 } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';

const checkoutKey = (req) => sha256(req.params.token); // never store the raw token

// Without the counters there is no abuse protection, so requests wait until Redis is back.
const unavailable = (error) => {
  if (/NOSCRIPT/.test(error.message)) {
    throw error; // Redis restarted: the store loads its script again
  }
  throw new AppError(503, 'TEMPORARILY_UNAVAILABLE', 'HelloPay is not available right now. Try again in a minute. Nothing was changed.');
};

/** Build the limiters. Without Redis (local tests) counts stay in memory. */
export function createLimiters(redis) {
  const limiter = (name, minutes, limit, options = {}) =>
    rateLimit({
      windowMs: minutes * 60_000,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      store: redis
        ? new RedisStore({ prefix: `hp:rl:${name}:`, sendCommand: (...args) => redis.call(...args).catch(unavailable) })
        : undefined,
      handler: (_req, _res, next) =>
        next(new AppError(429, 'RATE_LIMITED', 'Too many requests. Wait a moment and try again.')),
      ...options,
    });

  return {
    signIn: limiter('signin', 15, 20),
    apiAuth: limiter('api-auth', 5, 30, { skipSuccessfulRequests: true, requestWasSuccessful: (_req, res) => res.statusCode !== 401 }),
    api: limiter('api', 1, 300, { keyGenerator: (req) => String(req.credential._id) }),
    emailReports: limiter('email-reports', 1, 600),
    // Mobile customers often share one carrier IP, so the strict limits are per checkout link.
    checkoutIp: limiter('checkout-ip', 5, 2000),
    checkout: limiter('checkout', 5, 200, { keyGenerator: checkoutKey }),
    proof: limiter('proof', 15, 20, { keyGenerator: checkoutKey }),
  };
}
