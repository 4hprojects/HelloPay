import '../helpers/env.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../../src/config/index.js';

const valid = { ...process.env };

test('valid sandbox settings load', () => {
  assert.equal(loadConfig(valid).environment, 'test');
});

for (const value of ['true', '1', 'yes', 'TRUE']) {
  test(`refuses PAYMENT_LIVE_ENABLED=${value}`, () => {
    assert.throws(() => loadConfig({ ...valid, PAYMENT_LIVE_ENABLED: value }), /live payments are not released/);
  });
}

test('refuses a live environment, plain http hosts and out-of-range numbers', () => {
  assert.throws(() => loadConfig({ ...valid, APP_ENVIRONMENT: 'live' }), /APP_ENVIRONMENT/);
  assert.throws(() => loadConfig({ ...valid, APP_BASE_URL: 'http://pay.example.test' }), /https/);
  assert.throws(() => loadConfig({ ...valid, RESERVATION_MINUTES: '0' }), /RESERVATION_MINUTES/);
  assert.throws(() => loadConfig({ ...valid, APP_ENVIRONMENT: 'staging' }), /REDIS_URL/);
});

test('lists every missing secret without printing values', () => {
  const broken = { ...valid, SESSION_SECRET: 'short-secret-value', ENCRYPTION_KEY: '', MONGODB_URI: '' };
  assert.throws(() => loadConfig(broken), (error) => {
    assert.match(error.message, /SESSION_SECRET/);
    assert.match(error.message, /ENCRYPTION_KEY/);
    assert.match(error.message, /MONGODB_URI/);
    assert.doesNotMatch(error.message, /short-secret-value/);
    return true;
  });
});
