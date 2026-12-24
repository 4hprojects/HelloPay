import '../helpers/env.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createEngine } from '../../src/modules/ocr/engine.js';
import { prepareImage } from '../../src/modules/ocr/prepare.js';
import { parseReceipt } from '../../src/modules/validation/parse.js';
import { EXPECTED_FIELDS, EXPECTED_TEXT, receiptFile } from '../helpers/receipts.js';

const engine = createEngine();
after(() => engine.stop());

test('labelled receipts: text and fields are right, or left empty, never wrong without a warning', async (t) => {
  const missed = [];
  let total = 0;
  const fields = { exact: 0, unknown: [], wrong: [] };
  for (const [name, expected] of Object.entries(EXPECTED_TEXT)) {
    const { buffer } = await prepareImage(await receiptFile(name));
    const { text, lines } = await engine.recognize(buffer);
    const parsed = parseReceipt(lines);
    const read = {
      amount: parsed.amount && `${parsed.amount.amountMinor} ${parsed.amount.currency}`,
      reference: parsed.reference?.value ?? null,
      at: parsed.receipt?.at ?? null,
      name: parsed.recipientName?.value ?? null,
      account: parsed.accounts.find((account) => account.role !== 'sender')?.digits ?? null,
      status: parsed.status,
    };
    for (const [field, label] of Object.entries(EXPECTED_FIELDS[name])) {
      const wanted = field === 'at' && label ? new Date(label).toISOString() : label;
      if (read[field] === wanted) {
        fields.exact += 1;
      } else {
        (read[field] === null ? fields.unknown : fields.wrong).push(`${name} ${field}: ${read[field]}`);
      }
      if (name === 'bank-dark.webp' && field === 'reference') {
        assert.ok(parsed.reference.confidence < 80, 'the misread reference is marked unsure');
      }
    }
    total += expected.length;
    missed.push(...expected.filter((value) => !text.includes(value)).map((value) => `${name}: ${value}`));
  }
  t.diagnostic(`exact fields: ${total - missed.length} of ${total}; missed: ${missed.join(', ') || 'none'}`);
  t.diagnostic(`parsed fields: ${fields.exact} exact; unknown: ${fields.unknown.join(', ') || 'none'}; wrong: ${fields.wrong.join(', ') || 'none'}`);
  assert.deepEqual(fields.wrong, ['bank-dark.webp reference: 1B20261224000817']);
  assert.deepEqual(fields.unknown, ['one-line-reference.png name: null']); // printed without a label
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
