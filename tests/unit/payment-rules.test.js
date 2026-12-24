import '../helpers/env.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { formatMoney, maskEmail, STATE_DISPLAY } from '../../src/lib/present.js';
import { parsePaymentInput, parseReturnUrl } from '../../src/modules/payments/payment.input.js';
import { canTransition, STATES, TRANSITIONS } from '../../src/modules/payments/states.js';
import { parseOrigins } from '../../src/modules/projects/project.service.js';

const project = { slug: 'shop', allowedReturnOrigins: ['https://shop.example.test'] };
const body = {
  orderId: 'A-1',
  description: 'Bundle',
  amountMinor: 109900,
  currency: 'PHP',
  customer: { id: 'c1', email: 'C@Example.test' },
  returnUrl: 'https://shop.example.test/orders/1',
};

test('request hash ignores key order but not values', () => {
  const { requestHash } = parsePaymentInput(body, project);
  const reordered = Object.fromEntries(Object.entries(body).reverse());
  assert.equal(parsePaymentInput(reordered, project).requestHash, requestHash);
  assert.notEqual(parsePaymentInput({ ...body, amountMinor: 109901 }, project).requestHash, requestHash);
});

for (const [name, change, status] of [
  ['decimal amount', { amountMinor: 1099.5 }, 400],
  ['text amount', { amountMinor: '109900' }, 400],
  ['unsafe amount', { amountMinor: 2 ** 53 }, 400],
  ['unknown field', { discount: 5 }, 400],
  ['object order ID', { orderId: { $ne: null } }, 400],
  ['control character', { description: 'a\nb' }, 400],
  ['missing customer', { customer: null }, 400],
  ['another project', { projectId: 'other' }, 403],
  ['zero amount', { amountMinor: 0 }, 422],
  ['negative amount', { amountMinor: -100 }, 422],
  ['amount above cap', { amountMinor: 25_000_001 }, 422],
  ['unsupported currency', { currency: 'EUR' }, 422],
]) {
  test(`refuses ${name} with ${status}`, () => {
    assert.throws(() => parsePaymentInput({ ...body, ...change }, project), { status });
  });
}

test('T28: return URLs outside the allowlist are refused', () => {
  for (const url of [
    'https://shop.example.test.evil.test/x',
    'https://evil.test/?u=https://shop.example.test',
    'http://shop.example.test/',
    'https://shop.example.test:8443/',
    'https://user:pass@shop.example.test/',
    'https://shop.example.test@evil.test/',
    '//evil.test',
    'javascript:alert(1)',
  ]) {
    assert.throws(() => parseReturnUrl(url, project.allowedReturnOrigins), { code: 'RETURN_URL_NOT_ALLOWED' }, url);
  }
});

test('only bare secure origins can be registered', () => {
  assert.deepEqual(parseOrigins('https://a.test\nhttps://b.test/ https://a.test'), ['https://a.test', 'https://b.test']);
  for (const text of ['', 'http://a.test', 'https://a.test/path', 'https://*.a.test/x', 'a.test', 'null']) {
    assert.throws(() => parseOrigins(text), { code: 'INVALID_ORIGIN' }, text);
  }
});

test('state machine: every target exists and no state skips review to become verified', () => {
  for (const targets of Object.values(TRANSITIONS)) {
    assert.ok(targets.every((state) => STATES.includes(state)));
  }
  const canVerify = STATES.filter((state) => canTransition(state, 'verified'));
  assert.deepEqual(canVerify, ['pending_manual_verification', 'review_required', 'refund_pending', 'disputed']);
  assert.equal(canTransition('__proto__', 'verified'), false);
});

test('every state has display text, and only verified looks successful', () => {
  assert.deepEqual(Object.keys(STATE_DISPLAY).sort(), [...STATES].sort());
  const successful = STATES.filter((state) => STATE_DISPLAY[state].tone === 'success' || /verified/i.test(STATE_DISPLAY[state].label));
  assert.deepEqual(successful, ['verified']);
});

test('money is formatted exactly from minor units', () => {
  assert.equal(formatMoney(109900, 'PHP'), 'PHP 1,099.00');
  assert.equal(formatMoney(5, 'PHP'), 'PHP 0.05');
  assert.equal(formatMoney(25_000_000, 'PHP'), 'PHP 250,000.00');
  assert.equal(formatMoney(100_000_001, 'USD'), 'USD 1,000,000.01');
  assert.equal(maskEmail('runner@example.test'), 'r***@example.test');
});

test('the OpenAPI file lists exactly the states in the code', async () => {
  const document = JSON.parse(await readFile(new URL('../../docs/openapi.json', import.meta.url), 'utf8'));
  assert.deepEqual([...document.components.schemas.Status.properties.status.enum].sort(), [...STATES].sort());
});
