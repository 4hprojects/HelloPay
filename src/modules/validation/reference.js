import { keyedHash } from '../../lib/crypto.js';

/** A reference as banks compare it: no spaces or dashes, upper case, leading zeros kept. */
export const referenceKeyOf = (reference) => String(reference ?? '').replace(/[\s-]/g, '').toUpperCase() || null;

const LOOKALIKES = { O: '0', Q: '0', D: '0', I: '1', L: '1', Z: '2', S: '5', G: '6', B: '8' };

/** The same key with characters that OCR confuses made equal. For finding candidates only, never as the reference itself. */
export const foldReference = (reference) => referenceKeyOf(reference)?.replace(/[^A-Z0-9]/g, '').replace(/[OQDILZSGB]/g, (letter) => LOOKALIKES[letter]) || null;

const MIN_TAG_LENGTH = 6; // shorter references repeat by chance

/** A keyed hash, so equal references can be found without storing them in the clear. */
export function referenceTag(reference) {
  const folded = foldReference(reference);
  return folded && folded.length >= MIN_TAG_LENGTH ? keyedHash(`reference:${folded}`) : null;
}
