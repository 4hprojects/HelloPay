import '../helpers/env.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeCapacity } from '../../src/modules/capacity/capacity.service.js';

const account = { paused: false, reconciledThrough: new Date() };
const show = (change) => describeCapacity({ account, available: 1, fresh: true, usedPercent: 0, ...change });

test('usage levels change exactly at 75, 80, 90 and 95 percent', () => {
  const labels = [50, 74, 75, 79, 80, 89, 90, 94, 95, 99].map((usedPercent) => show({ usedPercent }).label);
  assert.equal(labels[0], 'Open');
  const changes = labels.map((label, index) => index > 0 && label !== labels[index - 1]);
  assert.deepEqual(changes, [false, false, true, false, true, false, true, false, true, false]);
});

test('a closed bank never reads as open', () => {
  assert.equal(show({ available: 0, usedPercent: 100 }).label, 'Closed: limit reached');
  assert.equal(show({ fresh: false }).label, 'Closed: bank check overdue');
  assert.equal(show({ fresh: false, account: { paused: false, reconciledThrough: null } }).label, 'Closed: never checked');
  assert.equal(show({ fresh: false, account: { ...account, paused: true } }).label, 'Paused');
});
