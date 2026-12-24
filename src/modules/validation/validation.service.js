import { config } from '../../config/index.js';
import { encrypt, keyedHash } from '../../lib/crypto.js';
import { BankTransaction, CheckoutReservation } from '../capacity/capacity.model.js';
import { ProofAttempt } from '../evidence/proof.model.js';
import { Payment } from '../payments/payment.model.js';
import { PaymentMethod } from '../providers/method.model.js';
import { ProofCheck } from './check.model.js';
import { nothingRead, parseReceipt, PARSER_VERSION } from './parse.js';
import { referenceKeyOf, referenceTag } from './reference.js';
import { evaluate, highestSeverity, RULES_VERSION } from './rules.js';

export const CHECK_VERSION = `${PARSER_VERSION}/${RULES_VERSION}`;
const EARLY_MS = 10 * 60_000;

function tagsOf(proof, parsed) {
  const { amount, receipt } = parsed;
  return {
    typedTag: referenceTag(proof.inputReference),
    readTag: referenceTag(parsed.reference?.value),
    detailTag: amount && receipt && !receipt.dayOnly ? keyedHash(`details:${amount.amountMinor}:${receipt.at}`) : null,
  };
}

/** Other payments, in any project, that were sent the same image, reference or receipt details. */
async function findDuplicates(proof, tags, session) {
  const elsewhere = { environment: config.environment, paymentId: { $ne: proof.paymentId } };
  const images = await ProofAttempt.find({ ...elsewhere, sha256: proof.sha256 }).session(session).lean();
  const references = [tags.typedTag, tags.readTag].filter(Boolean);
  const byReference = references.length
    ? await ProofCheck.find({ ...elsewhere, $or: [{ typedTag: { $in: references } }, { readTag: { $in: references } }] }).session(session).lean()
    : [];
  const byDetails = tags.detailTag ? await ProofCheck.find({ ...elsewhere, detailTag: tags.detailTag }).session(session).lean() : [];

  const ids = [...images, ...byReference, ...byDetails].map((item) => item.paymentId);
  const payments = await Payment.find({ _id: { $in: ids } }).select('publicId methodId').session(session).lean();
  const own = await Payment.findById(proof.paymentId).select('methodId').session(session).lean();
  const known = new Set(byReference.map((item) => String(item.paymentId)));
  const pick = (items) => payments.filter((payment) => items.some((item) => item.paymentId.equals(payment._id)));
  return {
    sameImage: pick(images).map((payment) => payment.publicId),
    sameReference: pick(byReference).map((payment) => ({ publicId: payment.publicId, sameProvider: payment.methodId.equals(own.methodId) })),
    // Two people can pay the same amount in the same minute. Different readable references settle it.
    sameDetails: pick(byDetails.filter((item) => !known.has(String(item.paymentId)) && !(item.readTag && tags.readTag))).map((payment) => payment.publicId),
  };
}

/** What the recorded bank money says, on every bank whose QR this payment showed. */
async function findCredits(payment, proof, parsed, session) {
  const reservations = await CheckoutReservation.find({ paymentId: payment._id }).session(session).lean();
  if (!reservations.length) {
    return null;
  }
  const accountId = { $in: reservations.map((item) => item.accountId) };
  const keys = [referenceKeyOf(proof.inputReference), referenceKeyOf(parsed.reference?.value)].filter(Boolean);
  const byReference = await BankTransaction.find({ accountId, direction: 'in', referenceKey: { $in: keys } }).session(session).lean();
  const uses = await CheckoutReservation.find({ bankTransactionId: { $in: byReference.map((credit) => credit._id) } }).session(session).lean();
  const sameAmount = await BankTransaction.countDocuments({
    accountId,
    direction: 'in',
    classification: 'unknown',
    voidedAt: null,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    receiptAt: { $gte: new Date(payment.qrShownAt.getTime() - EARLY_MS) },
  }).session(session);
  return {
    own: reservations.some((item) => item.bankTransactionId),
    byReference: byReference.map((credit) => ({ ...credit, usedBy: uses.find((use) => use.bankTransactionId.equals(credit._id))?.paymentId ?? null })),
    sameAmount,
  };
}

/**
 * Check a proof against the records as they are now.
 * @param lines OCR lines, or null when the receipt could not be read
 */
export async function checkProof({ payment, proof, lines }, session = null) {
  const readable = Boolean(lines);
  const parsed = readable ? parseReceipt(lines) : nothingRead();
  const tags = tagsOf(proof, parsed);
  const method = await PaymentMethod.findById(proof.methodId).session(session).lean();
  const duplicates = await findDuplicates(proof, tags, session);
  const ledger = await findCredits(payment, proof, parsed, session);
  const findings = evaluate({ payment, method, proof, parsed, readable, duplicates, ledger });
  return { parsed, tags, findings, risk: highestSeverity(findings) };
}

/** Check a proof and keep the result as it was at this moment. */
export async function recordCheck(input, session) {
  const { parsed, tags, findings, risk } = await checkProof(input, session);
  const { _id: proofId, paymentId, projectId } = input.proof;
  await ProofCheck.create([{ proofId, paymentId, projectId, version: CHECK_VERSION, risk, findings, parsedSealed: encrypt(JSON.stringify(parsed), 'proof.parsed'), ...tags }], { session });
  return { risk };
}
