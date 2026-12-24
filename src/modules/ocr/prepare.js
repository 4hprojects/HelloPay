// Adapted from helloRun src/services/ocr/ocr-preprocess.js.
import sharp from 'sharp';
import { config } from '../../config/index.js';
import '../evidence/image.js'; // limits which image decoders may run

export const PREPARE_VERSION = 'prepare-1';
const TARGET_WIDTH = 1600; // small screenshots read better enlarged
const MAX_SIDE = 4000;
const DARK_MEAN = 110;

/**
 * Build the grayscale working copy that OCR reads: upright, dark text on white, no metadata.
 * The original is never changed. Returns the scale needed to map boxes back to the upright original.
 */
export async function prepareImage(original) {
  const open = () => sharp(original, { limitInputPixels: config.maxProofPixels }).timeout({ seconds: 20 });
  const { autoOrient } = await open().metadata();
  const scale = Math.min(Math.max(1, TARGET_WIDTH / autoOrient.width), MAX_SIDE / Math.max(autoOrient.width, autoOrient.height));
  const gray = await open()
    .autoOrient()
    .flatten({ background: '#ffffff' })
    .greyscale()
    .resize({ width: Math.max(1, Math.round(autoOrient.width * scale)), height: Math.max(1, Math.round(autoOrient.height * scale)), fit: 'fill' })
    .png()
    .toBuffer();
  const { channels } = await sharp(gray).stats();
  const upright = sharp(gray);
  if (channels[0].mean < DARK_MEAN) {
    upright.negate({ alpha: false });
  }
  return { buffer: await upright.normalise().png({ compressionLevel: 3 }).toBuffer(), scale };
}
