// What signed-in people may change about their own account.
import express from 'express';
import { AppError } from '../../lib/errors.js';
import { renewSession } from '../../middleware/auth.js';
import { changePassword, confirmCode, replaceAuthenticator, replaceRecoveryCodes } from './auth.service.js';

export function createAccountRouter() {
  const router = express.Router();

  const render = (req, res, { error = null, codes = null, saved = false } = {}) =>
    res.status(error?.status ?? 200).render('admin/account', { title: 'My account', error: error?.message ?? null, codes, saved, mustChange: req.user.mustChangePassword });

  const act = (work) => async (req, res) => {
    try {
      await work(req, res);
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      render(req, res, { error });
    }
  };

  router.get('/', (req, res) => render(req, res, { saved: req.query.saved === '1' }));

  router.post('/password', act(async (req, res) => {
    const { current, password, repeat } = req.body;
    const sessionVersion = await changePassword(req.user, { current, password, repeat, confirm: () => confirmCode(req) }, req);
    // Every other session ends. This one goes on under a new ID.
    await renewSession(req, { auth: { ...req.session.auth, sessionVersion, verifiedAt: Date.now() } });
    res.redirect(303, '/admin/account?saved=1');
  }));

  router.post('/recovery-codes', act(async (req, res) => {
    const codes = await replaceRecoveryCodes(req.user, { confirm: () => confirmCode(req) }, req);
    render(req, res, { codes });
  }));

  router.post('/authenticator', act(async (req, res) => {
    await replaceAuthenticator(req.user, { current: req.body.current, confirm: () => confirmCode(req) }, req);
    await renewSession(req, { pending: { userId: String(req.user._id), at: Date.now() } });
    res.redirect(303, '/admin/setup');
  }));

  return router;
}
