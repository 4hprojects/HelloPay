import '../helpers/env.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signedMoney } from '../../src/lib/present.js';
import { csvCell, csvRow } from '../../src/modules/reports/csv.js';

test('cells that a spreadsheet would run become plain text', () => {
  for (const text of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', '  =1', '\n@x', '＝1', '=HYPERLINK("http://evil.example","x")']) {
    assert.match(csvCell(text), /^"?'/, JSON.stringify(text));
  }
  for (const text of ['Finisher bundle', '1099.00', 'a=b', 'HR-001', '2026-12-24 10:00']) {
    assert.equal(csvCell(text), text);
  }
});

test('commas, quotes and line breaks stay inside one cell', () => {
  assert.equal(csvRow(['a,b', 'say "hi"', 'two\nlines', null, undefined, 0]), '"a,b","say ""hi""","two\nlines",,,0\r\n');
});

test('results below zero show a minus sign', () => {
  assert.equal(signedMoney(-109_900, 'PHP'), '-PHP 1,099.00');
  assert.equal(signedMoney(0, 'PHP'), 'PHP 0.00');
});
