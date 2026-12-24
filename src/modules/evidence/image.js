// Adapted from helloRun src/services/ocr/ocr-preprocess.js (inspectImage).
import sharp from 'sharp';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';

// Only these three decoders may run in this process, whatever a file claims to be.
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadJpeg', 'VipsForeignLoadPng', 'VipsForeignLoadWebp'] });

const TYPES = [
  { format: 'jpeg', mime: 'image/jpeg', matches: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  { format: 'png', mime: 'image/png', matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { format: 'webp', mime: 'image/webp', matches: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
];
const MIN_SIDE = 200;

const refuse = (code, message) => new AppError(422, code, message);

/**
 * Check an upload by its content, never by its name or declared type.
 * The signature check comes first so only three decoders ever see customer bytes.
 */
export async function inspectImage(buffer) {
  const type = TYPES.find((item) => item.matches(buffer));
  if (!type) {
    throw refuse('IMAGE_TYPE', 'Choose a JPEG, PNG or WebP image.');
  }
  const options = { limitInputPixels: config.maxProofPixels, failOn: 'error' };
  let metadata;
  try {
    metadata = await sharp(buffer, options).timeout({ seconds: 10 }).metadata();
    if (metadata.format === type.format && (metadata.pages ?? 1) === 1) {
      // Decode every pixel to catch damaged files. Shrinking works row by row: reading all pixels at once
      // would write a large photo to a temporary file, and a container has little room for that.
      await sharp(buffer, options).timeout({ seconds: 10 }).resize(64, 64, { fit: 'fill', fastShrinkOnLoad: false }).raw().toBuffer();
    }
  } catch (error) {
    if (/pixel limit/i.test(error.message)) {
      throw refuse('IMAGE_TOO_LARGE', 'That image has too many pixels. Upload a normal screenshot.');
    }
    throw refuse('IMAGE_UNREADABLE', 'That image could not be read. Take a new screenshot and try again.');
  }
  if (metadata.format !== type.format || (metadata.pages ?? 1) !== 1) {
    throw refuse('IMAGE_TYPE', 'Choose a still JPEG, PNG or WebP image.');
  }
  if (metadata.width < MIN_SIDE || metadata.height < MIN_SIDE) {
    throw refuse('IMAGE_TOO_SMALL', 'That image is too small to read. Upload the full screenshot.');
  }
  return { mime: type.mime, width: metadata.width, height: metadata.height };
}
