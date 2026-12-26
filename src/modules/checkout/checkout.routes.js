import express from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import { config } from '../../config/index.js';
import { AppError, notFound } from '../../lib/errors.js';
import { inTurn } from '../../lib/in-turn.js';
import { noStore, sameOrigin } from '../../middleware/security.js';
import { hasMatchedCredit } from '../capacity/capacity.service.js';
import { restartPayment } from '../payments/payment.service.js';
import { canSubmitProof, submitProof } from '../evidence/proof.service.js';
import { listMethods } from '../providers/providers.js';
import { findCheckout, selectMethod } from './checkout.service.js';

const SAMPLE_QR = QRCode.toBuffer('HELLOPAY SAMPLE - NOT A PAYMENT CODE', {
  errorCorrectionLevel: 'M',
  margin: 4,
  scale: 8,
});

const WAITING_STATES = ['proof_submitted', 'processing', 'pending_manual_verification', 'review_required'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxProofBytes, files: 1, fields: 3, fieldSize: 1000, parts: 5 },
}).single('proof');

/** Run multer and turn its errors into messages a customer can act on. */
const receiveProof = (req, res, next) =>
  upload(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      req.uploadError = tooLarge
        ? new AppError(413, 'IMAGE_TOO_LARGE', `That image is over ${Math.floor(config.maxProofBytes / 1_048_576)} MB. Choose a smaller one.`)
        : new AppError(400, 'UPLOAD_INVALID', 'The upload was not understood. Choose one image and try again.');
    } else if (error) {
      req.uploadError = new AppError(400, 'UPLOAD_INVALID', 'The upload was interrupted. Try again.');
    }
    next();
  });

export function createCheckoutRouter(limiters) {
  const router = express.Router({ mergeParams: true });
  router.use(noStore, limiters.checkoutIp, limiters.checkout, sameOrigin);
  router.use(async (req, _res, next) => {
    req.checkout = await findCheckout(req.params.token);
    next();
  });

  async function renderCheckout(req, res, { error = null, reference = '' } = {}) {
    // Read again after an error: the payment may have moved on in another tab.
    const { payment, project } = error ? await findCheckout(req.params.token) : req.checkout;
    const methods = await listMethods(payment);
    const selected = methods.find((method) => method._id.equals(payment.methodId)) ?? null;
    const beingChecked = await hasMatchedCredit(payment._id);
    const choosing = payment.state === 'awaiting_payment' && !beingChecked && (!selected || req.query.change === '1');
    res.status(error?.status ?? 200).render('checkout/checkout', {
      title: `Pay ${project.name}`,
      base: `/checkout/${req.params.token}`,
      payment,
      project,
      methods,
      selected,
      choosing,
      beingChecked,
      error,
      reference,
      canSubmitProof: canSubmitProof(payment),
      waiting: WAITING_STATES.includes(payment.state),
      maxMegabytes: Math.floor(config.maxProofBytes / 1_048_576),
      maxProofBytes: config.maxProofBytes,
      supportEmail: project.supportEmail,
    });
  }

  router.get('/', (req, res) => renderCheckout(req, res));

  router.get('/status', (req, res) => {
    const { state, version } = req.checkout.payment;
    res.json({ status: state, version });
  });

  router.get('/qr.png', async (req, res) => {
    const { payment } = req.checkout;
    const selected = (await listMethods(payment)).find((method) => method._id.equals(payment.methodId));
    if (payment.state !== 'awaiting_payment' || !payment.qrShownAt || !selected?.usable || (await hasMatchedCredit(payment._id))) {
      throw notFound();
    }
    res.type('png');
    if (req.query.download === '1') {
      res.attachment('hellopay-sample-qr.png');
    }
    res.send(await SAMPLE_QR);
  });

  router.post('/method', express.urlencoded({ extended: false, limit: '5kb' }), async (req, res) => {
    try {
      // Customers of one bank share a counter, so a rush for the same bank goes one by one.
      await inTurn(`method:${req.body?.method}`, () => selectMethod(req.checkout.payment, req.body?.method));
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      await renderCheckout(req, res, { error });
      return;
    }
    res.redirect(303, `/checkout/${req.params.token}`);
  });

  router.post('/restart', async (req, res) => {
    try {
      await restartPayment(req.checkout.payment);
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      await renderCheckout(req, res, { error });
      return;
    }
    res.redirect(303, `/checkout/${req.params.token}`);
  });

  router.post('/proofs', limiters.proof, receiveProof, async (req, res) => {
    const wantsJson = req.accepts(['html', 'json']) === 'json';
    const reference = String(req.body?.reference ?? '').slice(0, 100);
    try {
      if (req.uploadError) {
        throw req.uploadError;
      }
      const { payment, attempt } = await submitProof(req.checkout.payment, { buffer: req.file?.buffer, reference });
      if (wantsJson) {
        res.status(201).json({ attemptId: String(attempt._id), status: payment.state });
        return;
      }
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      if (wantsJson) {
        res.status(error.status).json({ error: { code: error.code, message: error.message, correlationId: req.correlationId } });
        return;
      }
      await renderCheckout(req, res, { error, reference });
      return;
    }
    res.redirect(303, `/checkout/${req.params.token}`);
  });

  return router;
}
