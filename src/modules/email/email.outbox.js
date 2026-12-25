// Writes the customer's email for a payment change. See docs/EMAIL_QUOTA_MANAGER.md.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { config } from '../../config/index.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import { formatDate, formatMoney } from '../../lib/present.js';
import { User } from '../auth/user.model.js';
import { Project } from '../projects/project.model.js';
import { Refund } from '../review/refund.model.js';
import { EmailMessage } from './email.model.js';

const TEMPLATE = fileURLToPath(new URL('../../views/email/payment.ejs', import.meta.url));
const ALERT_TEMPLATE = fileURLToPath(new URL('../../views/email/alert.ejs', import.meta.url));
export const ALERTS_PER_DAY = 10; // customers need the rest of the daily quota
export const CRITICAL_ALERTS_PER_DAY = 5; // on top, so that warnings cannot silence a critical alert
const TEMPLATE_VERSION = 1;
const SEAL = 'email.content';

/** Changes that send an email. Everything else shows on the payment page only, to save the daily quota. */
const PURPOSE_OF = Object.freeze({
  verified: 'verified',
  correction_required: 'correction',
  rejected: 'rejected',
  partially_refunded: 'refund',
  refunded: 'refund',
  reversed: 'reversed',
});

/** Is this email still true? An email that waited for quota may have been overtaken by a later decision. */
export function isStillTrue(email, payment) {
  switch (email.purpose) {
    case 'verified':
      return ['verified', 'refund_pending', 'disputed'].includes(payment.state);
    case 'refund':
      return payment.state !== 'reversed';
    case 'correction':
    case 'rejected':
      return payment.version === email.stateVersion;
    default:
      return payment.state === 'reversed';
  }
}

function describe(purpose, { payment, project, refund, totalRefunded }) {
  const amount = formatMoney(payment.amountMinor, payment.currency);
  const order = `${project.name} order ${payment.orderId}`;
  switch (purpose) {
    case 'verified':
      return { subject: `Payment verified: ${order}`, status: 'Payment verified', tone: '#18794E', intro: `We received your payment of ${amount}. You do not need to do anything else.` };
    case 'correction':
      return { subject: `Action needed: ${order}`, status: 'Correction needed', tone: '#855800', intro: 'We could not confirm your payment from the proof you sent. Open your payment page to send another one. Do not pay again.', note: payment.customerMessage, button: 'Send another proof' };
    case 'rejected':
      return { subject: `Proof not accepted: ${order}`, status: 'Proof rejected', tone: '#B42318', intro: 'We could not match your proof to a payment we received. If you did pay, contact support and do not pay again.', note: payment.customerMessage };
    case 'refund': {
      const sent = formatMoney(refund.amountMinor, refund.currency);
      const partial = totalRefunded < payment.amountMinor;
      return {
        subject: `Refund sent: ${order}`, status: partial ? 'Partly refunded' : 'Refunded', tone: '#2457A7',
        intro: `We sent a refund of ${sent} to the account you paid from. Your bank may need time to show it.`,
        rows: [['This refund', sent], ...(totalRefunded === refund.amountMinor ? [] : [['Refunded in total', formatMoney(totalRefunded, payment.currency)]])],
      };
    }
    default:
      return { subject: `Payment reversed: ${order}`, status: 'Payment reversed', tone: '#B42318', intro: `Your payment of ${amount} was reversed and no longer counts for this order. Contact support if you did not expect this.` };
  }
}

/** Build the subject, HTML and plain text of one email. */
export async function renderEmail(purpose, facts) {
  const { payment, project, url, at } = facts;
  const { subject, status, tone, intro, note = null, button = 'View payment', rows = [] } = describe(purpose, facts);
  const view = {
    subject, status, tone, intro, note, button, url,
    rows: [['Amount', formatMoney(payment.amountMinor, payment.currency)], ...rows, ['For', payment.description], ['Order', payment.orderId], ['Payment ID', payment.publicId], ['Updated', formatDate(at)]],
    support: project.supportEmail,
    projectName: project.name,
  };
  const text = [
    status, '', intro, ...(note ? ['', `Message from our reviewer: ${note}`] : []), '',
    ...view.rows.map(([label, value]) => `${label}: ${value}`), '',
    `${button}: ${url}`, '',
    view.support ? `Need help? Write to ${view.support}` : `Need help? Contact ${project.name}.`,
    'HelloPay never asks for your password, PIN or one-time code.',
  ].join('\n');
  return { subject, html: await ejs.renderFile(TEMPLATE, view, { cache: true }), text };
}

/** Queue the email for a payment change. Pass the session that stores the change, so neither exists alone. */
export async function enqueueEmail(payment, event, url, session) {
  const purpose = PURPOSE_OF[payment.state];
  if (!purpose) {
    return;
  }
  const project = await Project.findById(payment.projectId, { name: 1, supportEmail: 1 }).session(session ?? null);
  const refunds = purpose === 'refund' ? await Refund.find({ paymentId: payment._id, state: 'sent' }).sort({ closedAt: 1 }).session(session ?? null).lean() : [];
  const content = await renderEmail(purpose, {
    payment, project, url, at: event.createdAt,
    refund: refunds.at(-1),
    totalRefunded: refunds.reduce((total, refund) => total + refund.amountMinor, 0),
  });
  await EmailMessage.create(
    [{
      eventId: event.eventId, purpose, templateVersion: TEMPLATE_VERSION,
      paymentId: payment._id, projectId: payment.projectId, publicId: payment.publicId, stateVersion: payment.version,
      to: payment.customer.email, subject: content.subject,
      contentSealed: encrypt(JSON.stringify({ ...content, replyTo: project.supportEmail }), SEAL),
    }],
    { session },
  );
}

export const openEmail = (email) => JSON.parse(decrypt(email.contentSealed, SEAL));

/** Tell every Super Admin about new alerts in one email each. */
export async function queueAlertEmail(alerts, now, session) {
  const admins = await User.find({ environment: config.environment, disabledAt: null, 'mfa.enabledAt': { $ne: null }, 'roles.role': 'super_admin' }).select('email').session(session).lean();
  const recent = await EmailMessage.countDocuments({ environment: config.environment, purpose: 'alert', createdAt: { $gt: new Date(now - 86_400_000) } }).session(session);
  const allowed = ALERTS_PER_DAY + (alerts.some((alert) => alert.severity === 'critical') ? CRITICAL_ALERTS_PER_DAY : 0);
  if (admins.length === 0 || recent + admins.length > allowed) {
    logger.warn('alert not emailed', { reason: admins.length === 0 ? 'NO_ADMIN' : 'DAILY_ALERT_LIMIT', alerts: alerts.map((alert) => alert.key) });
    return;
  }
  const subject = alerts.length === 1 ? `HelloPay alert: ${alerts[0].title}` : `HelloPay: ${alerts.length} new alerts`;
  const url = `${config.baseUrl}/admin/health`;
  const html = await ejs.renderFile(ALERT_TEMPLATE, { subject, alerts, url }, { cache: true });
  const text = [...alerts.flatMap(({ title, detail }) => [title, detail, '']), `Open System health: ${url}`].join('\n');
  const eventId = `alert-${randomUUID()}`;
  await EmailMessage.create(
    admins.map(({ email }) => ({ eventId, purpose: 'alert', templateVersion: TEMPLATE_VERSION, alertIds: alerts.map((alert) => alert._id), to: email, subject, contentSealed: encrypt(JSON.stringify({ subject, html, text, replyTo: null }), SEAL) })),
    { session, ordered: true },
  );
}
