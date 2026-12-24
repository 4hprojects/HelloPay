import express from 'express';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { notFound } from '../../lib/errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { actorOf } from '../projects/project.admin.js';
import { EmailMessage } from './email.model.js';
import { openEmail } from './email.outbox.js';
import { emailHealth, recheckUsage, retryEmail } from './email.service.js';

const PAGE = 50;
const LIST = 'publicId purpose to subject state attempts errorCode complainedAt createdAt';

/** Staff see the email, never the customer's private link. */
const hideLink = (text) => text.replace(/\/checkout\/[\w-]+/g, '/checkout/hidden');

export function createEmailAdminRouter() {
  const router = express.Router();
  router.use(requirePermission('emails.manage'));

  const find = async (id) => {
    const email = mongoose.isValidObjectId(id) ? await EmailMessage.findOne({ _id: id, environment: config.environment }).lean() : null;
    if (!email) {
      throw notFound('That email does not exist.');
    }
    return email;
  };

  router.get('/', async (_req, res) => {
    const list = (filter) => EmailMessage.find({ environment: config.environment, state: filter }).sort({ _id: -1 }).limit(PAGE).select(LIST).lean();
    const [failed, others, health] = await Promise.all([list('failed'), list({ $ne: 'failed' }), emailHealth()]);
    res.render('admin/emails', { title: 'Emails', rows: [...failed, ...others], health, page: PAGE });
  });

  router.post('/recheck', async (req, res) => {
    await recheckUsage(actorOf(req));
    res.redirect(303, '/admin/emails');
  });

  router.get('/:id', async (req, res) => {
    const email = await find(req.params.id);
    res.render('admin/email', { title: 'Email', email, text: hideLink(openEmail(email).text) });
  });

  router.get('/:id/preview', async (req, res) => {
    const { html } = openEmail(await find(req.params.id));
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'");
    res.type('html').send(hideLink(html));
  });

  router.post('/:id/retry', async (req, res) => {
    await retryEmail(req.params.id, actorOf(req));
    res.redirect(303, '/admin/emails');
  });

  return router;
}
