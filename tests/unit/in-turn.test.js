import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inTurn } from '../../src/lib/in-turn.js';

test('work with one key runs in order, other keys do not wait, and a failure stops nobody', async () => {
  const log = [];
  const job = (key, name, ms, fail) => inTurn(key, async () => {
    log.push(`${name} starts`);
    await sleep(ms);
    log.push(`${name} ends`);
    if (fail) {
      throw new Error(name);
    }
    return name;
  });
  const results = await Promise.allSettled([job('a', 'a1', 20, true), job('a', 'a2', 1), job('b', 'b1', 5)]);
  assert.deepEqual(results.map((result) => result.value ?? result.reason.message), ['a1', 'a2', 'b1']);
  assert.ok(log.indexOf('a1 ends') < log.indexOf('a2 starts'));
  assert.ok(log.indexOf('b1 ends') < log.indexOf('a1 ends'));
});
