import '../helpers/env.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nothingRead, parseReceipt } from '../../src/modules/validation/parse.js';
import { foldReference, referenceKeyOf, referenceTag } from '../../src/modules/validation/reference.js';
import { compareNames, evaluate, highestSeverity } from '../../src/modules/validation/rules.js';

const parse = (...texts) => parseReceipt(texts.map((text) => ({ text, confidence: 95, words: text.split(' ').map((word) => ({ text: word, confidence: 95 })) })));
const amountOf = (...texts) => { const { amount } = parse(...texts); return amount && [amount.amountMinor, amount.currency]; };
const timeOf = (...texts) => parse(...texts).receipt?.at ?? null;

test('amounts: exact digits, no partial numbers, no guessed currency', () => {
  assert.deepEqual(amountOf('PHP 1,099.00'), [109_900, 'PHP']);
  assert.deepEqual(amountOf('₱500'), [50_000, 'PHP']);
  assert.deepEqual(amountOf('Amount: 1099.00'), [109_900, null]);
  assert.deepEqual(amountOf('-PHP 1,099.00'), [109_900, 'PHP']);
  assert.deepEqual(amountOf('USD 20.00'), [2000, 'USD']);
  assert.deepEqual(amountOf('£1,099.00'), [109_900, null]);
  for (const text of ['PHP 1.099.00', 'PHP 1,09.00', 'PHP l,099.00', 'PHP 10,99', 'Order 1099', 'PHP 1,099.0O', 'PHP 0.00', '']) {
    assert.equal(amountOf(text), null, text);
  }
});

test('amounts: fees and balances are ignored, and conflicts stay unknown', () => {
  assert.deepEqual(amountOf('PHP 1,114.00', 'Amount PHP 1,099.00', 'Transfer fee PHP 15.00', 'Total PHP 1,114.00', 'Available balance PHP 9.00'), [109_900, 'PHP']);
  assert.equal(amountOf('PHP 1,114.00', 'PHP 1,099.00'), null);
  assert.equal(amountOf('Amount PHP 5.00', 'Amount PHP 6.00'), null);
  assert.equal(amountOf('Available balance PHP 8,000.00'), null);
});

test('dates: Manila time, and unclear dates stay unknown', () => {
  assert.equal(timeOf('Dec 24, 2026 2:49 PM'), '2026-12-24T06:49:00.000Z');
  assert.equal(timeOf('24 December 2026, 14:49'), '2026-12-24T06:49:00.000Z');
  assert.equal(timeOf('Date 2026-12-24', 'Time 12:05 AM'), '2026-12-23T16:05:00.000Z');
  assert.equal(timeOf('13/12/2026 08:00'), '2026-12-13T00:00:00.000Z');
  assert.equal(timeOf('12/13/2026 08:00'), '2026-12-13T00:00:00.000Z');
  assert.equal(timeOf('05/05/2026 08:00'), '2026-05-05T00:00:00.000Z');
  assert.equal(timeOf('Dec 24, 2026 2:49 PM GMT+8'), '2026-12-24T06:49:00.000Z');
  assert.deepEqual([parse('Dec 24, 2026').receipt.dayOnly, parse('Dec 24, 2026 25:70').receipt.dayOnly], [true, true]);
  for (const text of ['03/04/2027 10:20', 'Feb 31, 2026 10:00 AM', '2026-13-01 10:00', 'Dec 24, 2026 06:49 UTC', '10:20 PM']) {
    assert.equal(timeOf(text), null, text);
  }
  assert.equal(timeOf('Dec 24, 2026 2:49 PM', 'Dec 25, 2026 2:49 PM'), null);
});

test('references: digits are kept as printed, and never taken from other lines', () => {
  const referenceOf = (...texts) => parse(...texts).reference?.value ?? null;
  assert.equal(referenceOf('Reference No. 0012 3456 78901'), '0012 3456 78901');
  assert.equal(referenceOf('Ref No. 9012 345 678901 Dec 24, 2026 2:49 PM'), '9012 345 678901');
  assert.equal(referenceOf('Transaction ID', 'IB-2026-0001'), 'IB-2026-0001');
  for (const texts of [['Reference No.', 'Date Dec 24, 2026'], ['Reference No. pending'], ['Trace no. 123456'], ['0012 3456 78901'], ['Ref No. 111222333', 'Reference No. 444555666'], ['Refund 12345678']]) {
    assert.equal(referenceOf(...texts), null, texts.join('|'));
  }
});

test('accounts and status: sender and receiver stay apart, help text is not a status', () => {
  assert.deepEqual(parse('From Test Sender ****1111', 'To Sample Payee ****4321').accounts.map(({ digits, role }) => [digits, role]), [['1111', 'sender'], ['4321', 'recipient']]);
  assert.deepEqual(parse('From', 'Test Sender', 'Account ****1111').accounts.map(({ role }) => role), ['sender']);
  assert.deepEqual(parse('To Tomas Reyes').recipientName.value, 'Tomas Reyes');
  assert.equal(parse('Total PHP 5.00').recipientName, null);
  assert.equal(parse('Payment successful', 'If your transfer failed please contact our support team').status, 'success');
  assert.equal(parse('Payment unsuccessful').status, 'failed');
  assert.equal(parse('Successfully scheduled').status, 'pending');
  assert.equal(parse('Receipt').status, null);
});

test('hostile text cannot stall the parser', () => {
  const started = performance.now();
  parse('9'.repeat(20_000), '1,'.repeat(10_000), `Account ${'* '.repeat(10_000)}`, `Ref No. ${'A '.repeat(10_000)}`, `Account ${'1 '.repeat(10_000)}`, `Dec ${' '.repeat(20_000)}`);
  // The most lines that are kept, each as bad as possible.
  parseReceipt(Array.from({ length: 400 }, () => ({ text: `Account ${'* '.repeat(5000)}`, confidence: 95, words: [] })));
  assert.ok(performance.now() - started < 1000);
});

test('reference keys keep leading zeros; look-alikes only link candidates', () => {
  assert.equal(referenceKeyOf(' 000-12 34ab'), '0001234AB');
  assert.equal(referenceKeyOf(' - '), null);
  assert.equal(foldReference('IB2026'), foldReference('1B2026'));
  assert.notEqual(referenceTag('0012345'), referenceTag('12345678'));
  assert.equal(referenceTag('12345'), null, 'too short to compare');
  assert.match(referenceTag('123456'), /^[0-9a-f]{64}$/);
});

test('names: order and case do not matter, masked or slightly misread names are unclear', () => {
  for (const [read, expected, result] of [
    ['SAMPLE PAYEE', 'Sample Payee', 'match'], ['Payee, Sample', 'Sample Payee', 'match'], ['Sa***e P.', 'Sample Payee', 'unclear'], ['Samp1e Payee', 'Sample Payee', 'unclear'],
    ['Someone Else', 'Sample Payee', 'different'], ['X*** P***', 'Sample Payee', 'different'], ['Bo', 'Al', 'different'],
  ]) {
    assert.equal(compareNames(read, expected), result, read);
  }
});

// One good case, changed one detail at a time.
const at = (time) => new Date(`2026-12-24T${time}:00+08:00`);
const base = () => ({
  payment: { _id: { equals: (id) => id === 'me' }, amountMinor: 109_900, currency: 'PHP', qrShownAt: at('14:40'), expiresAt: at('15:10') },
  method: { payeeName: 'Sample Payee', maskedAccount: '4321' },
  proof: { inputReference: '0012 3456 78901', createdAt: at('14:52') },
  parsed: parse('Payment successful', 'PHP 1,099.00', 'Paid to Sample Payee', 'Account ****4321', 'Reference No. 0012 3456 78901', 'Dec 24, 2026 2:49 PM'),
  readable: true,
  duplicates: { sameImage: [], sameReference: [], sameDetails: [] },
  ledger: { own: true, byReference: [], sameAmount: 0 },
});
const credit = (amountMinor, usedBy = null) => ({ amountMinor, usedBy: usedBy && { equals: (id) => id === usedBy || id?.equals?.(usedBy) } });

test('a matching receipt has no difference, and is still not called verified', () => {
  const findings = evaluate(base());
  assert.deepEqual(findings.map((finding) => finding.code), ['CREDIT_MATCHED']);
  assert.equal(highestSeverity(findings), 'low');
  assert.doesNotMatch(JSON.stringify(findings), /verified|approved/i);
});

test('T07 and every rule: one changed detail gives exactly the expected finding', () => {
  const cases = [
    ['VAL01 high AMOUNT_DIFFERENT', (c) => { c.parsed.amount.amountMinor = 109_800; }],
    ['VAL01 high AMOUNT_DIFFERENT', (c) => { c.parsed.amount.currency = 'USD'; }],
    ['VAL01 medium CURRENCY_UNKNOWN', (c) => { c.parsed.amount.currency = null; }],
    ['VAL01 medium AMOUNT_UNKNOWN', (c) => { c.parsed.amount = null; }],
    ['VAL02 high ACCOUNT_DIFFERENT', (c) => { c.parsed.accounts[0].digits = '9999'; }],
    ['VAL02 medium NAME_DIFFERENT', (c) => { c.parsed.recipientName.value = 'Someone Else'; }],
    ['VAL02 high NAME_DIFFERENT', (c) => { c.parsed.recipientName.value = 'Someone Else'; c.parsed.accounts = []; }],
    ['VAL02 medium RECIPIENT_UNKNOWN', (c) => { c.parsed.recipientName = null; c.parsed.accounts = [{ digits: '4321', role: 'sender' }]; }],
    ['VAL03 high PAID_BEFORE_CHECKOUT', (c) => { c.parsed.receipt.at = at('14:29').toISOString(); }],
    ['VAL03 high DATED_IN_FUTURE', (c) => { c.parsed.receipt.at = at('15:03').toISOString(); }],
    ['VAL03 medium PAID_LATE', (c) => { c.parsed.receipt.at = at('15:30').toISOString(); c.proof.createdAt = at('15:31'); }],
    ['VAL03 medium TIME_UNKNOWN', (c) => { c.parsed.receipt = null; }],
    ['VAL04 high NOT_COMPLETED', (c) => { c.parsed.status = 'failed'; }],
    ['VAL04 high NOT_COMPLETED', (c) => { c.parsed.status = 'pending'; }],
    ['VAL04 medium STATUS_UNKNOWN', (c) => { c.parsed.status = null; }],
    ['VAL05 high REFERENCE_REUSED', (c) => { c.duplicates.sameReference = [{ publicId: 'HP-A', sameProvider: true }]; }],
    ['VAL05 medium REFERENCE_REUSED_OTHER_BANK', (c) => { c.duplicates.sameReference = [{ publicId: 'HP-A', sameProvider: false }]; }],
    ['VAL06 high IMAGE_REUSED', (c) => { c.duplicates.sameImage = ['HP-A']; }],
    ['VAL07 medium DETAILS_REPEATED', (c) => { c.duplicates.sameDetails = ['HP-A']; }],
    ['VAL08 medium UNSURE_READING', (c) => { c.parsed.reference.confidence = 36; }],
    ['VAL08 medium REFERENCE_UNKNOWN', (c) => { c.parsed.reference = null; }],
    ['VAL08 medium REFERENCE_LOOKALIKE', (c) => { c.parsed.reference.value = 'OO12 3456 789OI'; }],
    ['VAL08 medium REFERENCE_PARTIAL', (c) => { c.proof.inputReference = '3456 78901'; }],
    ['VAL08 high REFERENCE_DIFFERENT', (c) => { c.proof.inputReference = '0012 3456 78902'; }],
    ['VAL08 high REFERENCE_DIFFERENT', (c) => { c.proof.inputReference = '8901'; }],
    ['VAL09 medium NO_CREDIT', (c) => { c.ledger.own = false; }],
    ['VAL09 medium CREDIT_UNCLEAR', (c) => { c.ledger.own = false; c.ledger.sameAmount = 2; }],
    ['VAL09 low CREDIT_FOUND', (c) => { c.ledger = { own: false, byReference: [credit(109_900)], sameAmount: 1 }; }],
    ['VAL09 high CREDIT_AMOUNT_DIFFERENT', (c) => { c.ledger = { own: false, byReference: [credit(109_800)], sameAmount: 0 }; }],
    ['VAL09 critical CREDIT_ALREADY_USED', (c) => { c.ledger = { own: false, byReference: [{ amountMinor: 109_900, usedBy: { equals: () => false } }], sameAmount: 0 }; }],
  ];
  for (const [expected, change] of cases) {
    const input = base();
    change(input);
    const findings = evaluate(input).filter((finding) => finding.code !== 'CREDIT_MATCHED');
    assert.deepEqual(findings.map((finding) => `${finding.rule} ${finding.severity} ${finding.code}`), [expected]);
    assert.doesNotMatch(findings[0].message, /0012|3456|Someone|fraud/i, 'messages hide private values and accuse nobody');
  }
});

test('small clock differences, whole days and methods without a bank raise nothing', () => {
  for (const change of [
    (c) => { c.parsed.receipt.at = at('14:31').toISOString(); },
    (c) => { c.parsed.receipt.at = at('15:01').toISOString(); },
    (c) => { c.parsed.receipt = { at: at('00:00').toISOString(), dayOnly: true, confidence: 95 }; },
    (c) => { c.ledger = null; },
  ]) {
    const input = base();
    change(input);
    assert.deepEqual(evaluate(input).filter((finding) => finding.severity !== 'low'), []);
  }
});

test('T06: an unreadable receipt gives one finding and no guessed values', () => {
  const findings = evaluate({ ...base(), parsed: nothingRead(), readable: false, ledger: null });
  assert.deepEqual(findings.map((finding) => finding.code), ['NOT_READABLE']);
  assert.ok(Object.values(nothingRead()).slice(1, 5).every((value) => value === null || value.length === 0));
});
