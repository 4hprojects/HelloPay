import '../helpers/env.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createEngine } from '../../src/modules/ocr/engine.js';
import { prepareImage } from '../../src/modules/ocr/prepare.js';
import { EXPECTED_TEXT, receiptFile } from '../helpers/receipts.js';

const engine = createEngine();
after(() => engine.stop());

test('fictional receipts: light, dark, compressed, Taglish and sideways layouts are read', async (t) => {
  const missed = [];
  let total = 0;
  for (const [name, expected] of Object.entries(EXPECTED_TEXT)) {
    const { buffer } = await prepareImage(await receiptFile(name));
    const { text } = await engine.recognize(buffer);
    total += expected.length;
    missed.push(...expected.filter((value) => !text.includes(value)).map((value) => `${name}: ${value}`));
  }
  t.diagnostic(`exact fields: ${total - missed.length} of ${total}; missed: ${missed.join(', ') || 'none'}`);
  // Known miss: "IB2026..." is read as "1B2026...". Letters and digits that look alike are never corrected here.
  assert.deepEqual(missed, ['bank-dark.webp: IB20261224000817']);
});

test('the working copy is upright, dark on light, and has no metadata', async () => {
  const original = await receiptFile('sideways-photo.jpg');
  const before = await sharp(original).metadata();
  assert.ok(before.width > before.height && before.orientation === 6 && before.exif);
  const { buffer, scale } = await prepareImage(original);
  const after = await sharp(buffer).metadata();
  assert.ok(after.height > after.width);
  assert.equal(after.exif, undefined);
  assert.equal(after.orientation, undefined);
  assert.equal(Math.round(before.height * scale), after.width);
  const dark = await prepareImage(await receiptFile('bank-dark.webp'));
  assert.ok((await sharp(dark.buffer).stats()).channels[0].mean > 128);
});

test('images are read one at a time, and a stuck or broken reader is replaced', async () => {
  let started = 0;
  let stopped = 0;
  let active = 0;
  let mode = 'ok';
  const start = async () => {
    started += 1;
    return {
      setParameters: async () => {},
      terminate: async () => { stopped += 1; },
      recognize: async () => {
        active += 1;
        assert.equal(active, 1, 'only one image at a time');
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        if (mode === 'stuck') {
          return new Promise(() => {});
        }
        if (mode === 'broken') {
          throw new Error('text from a receipt');
        }
        return { data: { text: 'ok', confidence: 90, blocks: null } };
      },
    };
  };
  const fake = createEngine({ start, timeoutMs: 40, recycleAfter: 3 });
  await Promise.all([1, 2, 3].map(() => fake.recognize(Buffer.alloc(0))));
  assert.deepEqual([started, stopped], [1, 0]);
  await fake.recognize(Buffer.alloc(0));
  assert.deepEqual([started, stopped], [2, 1], 'recycled');
  mode = 'stuck';
  await assert.rejects(fake.recognize(Buffer.alloc(0)), { code: 'OCR_TIMEOUT' });
  mode = 'broken';
  await assert.rejects(fake.recognize(Buffer.alloc(0)), { code: 'OCR_ENGINE_FAILED', message: 'OCR_ENGINE_FAILED' });
  mode = 'ok';
  assert.equal((await fake.recognize(Buffer.alloc(0))).text, 'ok');
  assert.deepEqual([started, stopped], [4, 3]);
});
