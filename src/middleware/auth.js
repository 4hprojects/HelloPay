import session from 'express-session';
import MongoStore from 'connect-mongo';
import mongoose from 'mongoose';
import { config } from '../config/index.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../modules/audit/audit.js';
import { can } from '../modules/auth/roles.js';
import { User } from '../modules/auth/user.model.js';

const IDLE_MS = 30 * 60_000;
const ABSOLUTE_MS = 8 * 60 * 60_000;
const RECENT_AUTH_MS = 10 * 60_000;

export const createSession = () =>
  session({
    name: 'hellopay.sid',
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.secureCookies,
      path: '/admin',
      maxAge: IDLE_MS,
    },
    store: MongoStore.create({
      client: mongoose.connection.getClient(),
      dbName: mongoose.connection.name,
      collectionName: 'sessions',
      ttl: IDLE_MS / 1000,
    }),
  });

/** Replace the session ID at each privilege change to prevent fixation. */
export const renewSession = (req, data) =>
  new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) {
        reject(error);
        return;
      }
      Object.assign(req.session, data);
      resolve();
    });
  });

/** Load the signed-in user on every request, so disabling an account works at once. */
export async function requireUser(req, res, next) {
  const auth = req.session.auth;
  const user = auth ? await User.findById(auth.userId) : null;
  const valid =
    user &&
    !user.disabledAt &&
    user.sessionVersion === auth.sessionVersion &&
    Date.now() - auth.signedInAt < ABSOLUTE_MS;
  if (!valid) {
    delete req.session.auth;
    res.redirect(303, '/admin/login');
    return;
  }
  req.user = user;
  res.locals.user = user;
  res.locals.can = (permission) => can(user, permission);
  if (user.mustChangePassword && !/^\/(account(\/|$)|logout$)/.test(req.path)) {
    res.redirect(303, '/admin/account');
    return;
  }
  next();
}

export const requirePermission =
  (...permissions) =>
  async (req, _res, next) => {
    if (!permissions.some((permission) => can(req.user, permission))) {
      await writeAudit({
        actorType: 'user',
        actorId: String(req.user._id),
        action: 'access.denied',
        outcome: 'denied',
        entityType: 'permission',
        entityId: permissions.join('|'),
        correlationId: req.correlationId,
      });
      throw new AppError(403, 'FORBIDDEN', 'Your role does not allow this.');
    }
    next();
  };

/** Sensitive changes need a password and code entered in the last 10 minutes. */
export const requireRecentAuth = (req, res, next) => demandRecentAuth(req, res, next, '/admin');

/** The same check for forms: after signing in again the user is back on the form's page. */
export const requireRecentAuthFor = (pageOf) => (req, res, next) => demandRecentAuth(req, res, next, pageOf(req));

function demandRecentAuth(req, res, next, formPage) {
  if (Date.now() - req.session.auth.verifiedAt < RECENT_AUTH_MS) {
    next();
    return;
  }
  // A form post cannot be replayed after the redirect, so return to a page.
  req.session.returnTo = req.method === 'GET' ? req.originalUrl : formPage;
  res.redirect(303, '/admin/confirm');
}
