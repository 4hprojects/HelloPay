// Adapted from helloRun src/services/ocr/ocr-engine.js.
import { createRequire } from 'node:module';
import path from 'node:path';
import { createWorker } from 'tesseract.js';

const require = createRequire(import.meta.url);
const packageOf = (name) => require(`${name}/package.json`);
// Language data ships as a package, so nothing is downloaded and no proof leaves this machine.
const LANGUAGE_DIR = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');

export const ENGINE_VERSION = `tesseract.js-${packageOf('tesseract.js').version}/eng-${packageOf('@tesseract.js-data/eng').version}-best_int`;

export class OcrError extends Error {
  constructor(code) {
    super(code);
    this.name = 'OcrError';
    this.code = code;
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new OcrError('OCR_TIMEOUT')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * One OCR thread that reads one image at a time. It is replaced after a timeout or an error,
 * and after `recycleAfter` images so its memory is returned.
 */
export function createEngine({ timeoutMs = 60_000, recycleAfter = 50, start = createWorker } = {}) {
  let worker = null;
  let used = 0;
  let queue = Promise.resolve();

  async function stop() {
    const current = worker;
    worker = null;
    used = 0;
    await current?.terminate();
  }

  async function read(buffer) {
    if (used >= recycleAfter) {
      await stop();
    }
    if (!worker) {
      const starting = start('eng', 1, { langPath: LANGUAGE_DIR, cacheMethod: 'none', errorHandler: () => {} });
      try {
        worker = await withTimeout(starting, timeoutMs);
        // Mode 6 reads the page as rows, which keeps a label next to its value.
        await worker.setParameters({ tessedit_pageseg_mode: '6', user_defined_dpi: '300' });
      } catch (error) {
        starting.then((late) => late.terminate()).catch(() => {});
        throw error;
      }
    }
    used += 1;
    const { data } = await withTimeout(worker.recognize(buffer, {}, { text: true, blocks: true }), timeoutMs);
    const lines = (data.blocks ?? []).flatMap((block) => block.paragraphs.flatMap((paragraph) => paragraph.lines));
    return {
      text: data.text,
      confidence: data.confidence,
      lines: lines.map(({ text, confidence, bbox, words }) => ({
        text: text.trim(),
        confidence,
        bbox,
        words: words.map((word) => ({ text: word.text, confidence: word.confidence, bbox: word.bbox })),
      })),
    };
  }

  const recognize = (buffer) => {
    const result = queue.then(async () => {
      try {
        return await read(buffer);
      } catch (error) {
        await stop().catch(() => {});
        throw error instanceof OcrError ? error : new OcrError('OCR_ENGINE_FAILED');
      }
    });
    queue = result.catch(() => {});
    return result;
  };

  return { recognize, stop };
}
