import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { isDuplicateKey } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { readEvidence } from '../evidence/storage.js';
import { Payment } from '../payments/payment.model.js';
import { transition } from '../payments/payment.service.js';
import { ProofCheck } from '../validation/check.model.js';
import { CHECK_VERSION, recordCheck } from '../validation/validation.service.js';
import { ENGINE_VERSION } from './engine.js';
import { OcrJob, OcrResult } from './ocr.model.js';
import { PREPARE_VERSION, prepareImage } from './prepare.js';

export const OCR_VERSION = `${ENGINE_VERSION}/${PREPARE_VERSION}`;
export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 5 * 60_000; // longer than every timeout in one attempt added together
const RETRY_MS = [10_000, 60_000];
const PURPOSE = 'ocr.content';
const SYSTEM = { actorType: 'system', actorId: 'ocr-worker' };
// Provisional: below this much clearly read text, a person should not expect help from OCR.
const CLEAR_WORD = 60;
const MIN_CLEAR_CHARACTERS = 10;
const MAX_TEXT = 20_000;
const MAX_LINES = 400;
const MAX_WORDS_PER_LINE = 60;

/** Queue a proof for reading. Pass the session that stores the proof, so neither exists alone. */
export const enqueueReading = (proof, session) => OcrJob.create([{ proofId: proof._id }], { session });

/** Queue proofs that have no job, such as those sent before this worker existed. */
export async function enqueueMissing() {
  const missing = await ProofAttempt.aggregate([
    { $match: { environment: config.environment } },
    { $lookup: { from: OcrJob.collection.name, localField: '_id', foreignField: 'proofId', as: 'jobs' } },
    { $match: { jobs: { $size: 0 } } },
    { $project: { _id: 1 } },
  ]);
  for (const { _id } of missing) {
    await OcrJob.updateOne({ proofId: _id }, { $setOnInsert: { environment: config.environment } }, { upsert: true });
  }
  return missing.length;
}

/** Check proofs that were read before the current rules existed. Their payments stay where they are. */
export async function checkMissing() {
  const missing = await OcrJob.aggregate([
    { $match: { environment: config.environment, state: { $in: ['done', 'failed'] } } },
    { $lookup: { from: ProofCheck.collection.name, localField: 'proofId', foreignField: 'proofId', as: 'checks' } },
    { $match: { 'checks.version': { $ne: CHECK_VERSION } } },
    { $project: { proofId: 1 } },
  ]);
  for (const { proofId } of missing) {
    const proof = await ProofAttempt.findById(proofId);
    if (!proof) {
      continue;
    }
    const payment = await Payment.findById(proof.paymentId);
    const result = await OcrResult.findOne({ proofId }).sort({ _id: -1 });
    try {
      await withTransaction((session) => recordCheck({ payment, proof, lines: linesOf(result) }, session));
    } catch (error) {
      if (!isDuplicateKey(error)) { // another worker checked it first
        throw error;
      }
    }
  }
  return missing.length;
}

/** Take the next due job. A job whose worker died is due again when its lease ends. */
const claimJob = (now) =>
  OcrJob.findOneAndUpdate(
    { environment: config.environment, state: { $in: ['queued', 'running'] }, dueAt: { $lte: now } },
    { $set: { state: 'running', lease: randomUUID(), dueAt: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
    { sort: { dueAt: 1 }, returnDocument: 'after' },
  );

/**
 * Close the job, store its result and move the payment on, all or nothing.
 * Does nothing when another worker has taken the job over.
 */
function finish(job, { state, errorCode = null, result = null }) {
  return withTransaction(async (session) => {
    const closed = await OcrJob.findOneAndUpdate(
      { _id: job._id, state: 'running', lease: job.lease },
      { $set: { state, errorCode, lease: null } },
      { session },
    );
    if (!closed) {
      return false;
    }
    const proof = await ProofAttempt.findById(job.proofId).session(session);
    if (!proof) {
      return true;
    }
    if (result) {
      await OcrResult.create([{ proofId: proof._id, paymentId: proof.paymentId, projectId: proof.projectId, version: OCR_VERSION, ...result }], { session });
    }
    const payment = await Payment.findById(proof.paymentId).session(session);
    const { risk } = await recordCheck({ payment, proof, lines: linesOf(result) }, session);
    // Only the newest proof moves a payment, and only if nobody has moved it already.
    if (payment.state === 'proof_submitted' && payment.proofAttempts === proof.attempt) {
      const readable = Boolean(result?.readable);
      const closer = !readable || ['high', 'critical'].includes(risk);
      await transition(
        payment,
        closer ? 'review_required' : 'pending_manual_verification',
        { actor: SYSTEM, reason: !readable ? 'Receipt text could not be read' : closer ? 'Receipt checks found differences' : 'Receipt text read' },
        session,
      );
    }
    return true;
  });
}

function summarize({ text, lines, confidence }, scale) {
  const toOriginal = ({ x0, y0, x1, y1 }) => [x0, y0, x1, y1].map((value) => Math.round(value / scale));
  const words = lines.flatMap((line) => line.words);
  const clear = words
    .filter((word) => word.confidence >= CLEAR_WORD)
    .reduce((sum, word) => sum + word.text.replace(/[^\p{L}\p{N}]/gu, '').length, 0);
  const kept = lines.slice(0, MAX_LINES).map((line) => ({
    text: line.text,
    confidence: Math.round(line.confidence),
    box: toOriginal(line.bbox),
    words: line.words.slice(0, MAX_WORDS_PER_LINE).map((word) => ({ text: word.text, confidence: Math.round(word.confidence), box: toOriginal(word.bbox) })),
  }));
  return {
    readable: clear >= MIN_CLEAR_CHARACTERS,
    confidence: Math.round(confidence),
    contentSealed: encrypt(JSON.stringify({ text: text.slice(0, MAX_TEXT), lines: kept }), PURPOSE),
  };
}

export const openContent = (result) => JSON.parse(decrypt(result.contentSealed, PURPOSE));

/** Lines for the checks, or null when the receipt was not clear enough to rely on. */
export const linesOf = (result) => (result?.readable ? openContent(result).lines : null);

// These will not improve by trying again.
const PERMANENT = new Set(['EVIDENCE_MISSING', 'EVIDENCE_DAMAGED', 'PROOF_MISSING']);

/** Process one due job. Returns false when nothing is waiting. */
export async function processNext(engine, now = new Date()) {
  const job = await claimJob(now);
  if (!job) {
    return false;
  }
  if (job.attempts > MAX_ATTEMPTS) {
    // Every attempt ended without an answer, so the image probably crashes the worker.
    await finish(job, { state: 'failed', errorCode: 'WORKER_STOPPED' });
    logger.error('receipt reading gave up', { jobId: String(job._id), errorCode: 'WORKER_STOPPED' });
    return true;
  }
  let result;
  try {
    const proof = await ProofAttempt.findById(job.proofId);
    if (!proof) {
      throw Object.assign(new Error('Proof record is missing'), { code: 'PROOF_MISSING' });
    }
    const { buffer, scale } = await prepareImage(await readEvidence(proof));
    result = summarize(await engine.recognize(buffer), scale);
  } catch (error) {
    // The code only: a message could quote text from the receipt.
    const errorCode = /^[A-Z_]{3,40}$/.test(error.code) ? error.code : 'IMAGE_FAILED';
    const final = PERMANENT.has(errorCode) || job.attempts >= MAX_ATTEMPTS;
    logger.error('receipt reading failed', { jobId: String(job._id), errorCode, attempt: job.attempts, final });
    if (final) {
      await finish(job, { state: 'failed', errorCode });
    } else {
      await OcrJob.updateOne(
        { _id: job._id, state: 'running', lease: job.lease },
        { $set: { state: 'queued', lease: null, errorCode, dueAt: new Date(now.getTime() + RETRY_MS[job.attempts - 1]) } },
      );
    }
    return true;
  }
  await finish(job, { state: 'done', result });
  return true;
}
