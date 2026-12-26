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

test('R12: old keys need a hash key, and every key is checked', () => {
  const key = (letter) => Buffer.alloc(32, letter).toString('base64');
  const plain = loadConfig({ ...valid, ENCRYPTION_KEY: key('a') });
  assert.deepEqual([plain.encryptionKeys.length, plain.hashKey.equals(plain.encryptionKeys[0])], [1, true]);
  const replaced = { ...valid, ENCRYPTION_KEY: key('b'), ENCRYPTION_KEYS_OLD: key('a') };
  assert.throws(() => loadConfig(replaced), /HASH_KEY is required/);
  const loaded = loadConfig({ ...replaced, HASH_KEY: key('a') });
  assert.deepEqual(loaded.encryptionKeys.map((item) => item.toString()), ['b'.repeat(32), 'a'.repeat(32)]);
  assert.ok(loaded.hashKey.equals(plain.hashKey));
  assert.throws(() => loadConfig({ ...replaced, HASH_KEY: 'c2hvcnQ=' }), /HASH_KEY must be 32 bytes/);
  assert.throws(() => loadConfig({ ...replaced, HASH_KEY: key('a'), ENCRYPTION_KEYS_OLD: 'c2hvcnQ=' }), (error) => /ENCRYPTION_KEYS_OLD must be 32/.test(error.message) && !error.message.includes('c2hvcnQ='));
});

test('only the pretend email sender can be chosen, and the caps cannot be raised', () => {
  assert.throws(() => loadConfig({ ...valid, EMAIL_PROVIDER: 'resend' }), /real email is not released/);
  assert.throws(() => loadConfig({ ...valid, RESEND_DAILY_CAP: '101' }), /RESEND_DAILY_CAP/);
  assert.throws(() => loadConfig({ ...valid, RESEND_MONTHLY_CAP: '3001' }), /RESEND_MONTHLY_CAP/);
  const loaded = loadConfig({ ...valid, RESEND_API_KEY: 'a-key-that-stays-unused', RESEND_DAILY_CAP: '40' });
  assert.equal(loaded.emailDailyCap, 40);
  assert.ok(!JSON.stringify(loaded).includes('stays-unused'));
});

test('R01: development refuses a database on another machine unless that is said on purpose', () => {
  const dev = { ...valid, APP_ENVIRONMENT: 'development' };
  const remote = [
    'mongodb+srv://person:hidden-word@cluster.example.net/app',
    'mongodb://person:hidden-word@db.example.net:27017/app',
    'mongodb://127.0.0.1:27017,db.example.net:27017/app',
    'mongodb://localhost@db.example.net/app',
    'mongodb://127.0.0.1.example.net/app',
  ];
  for (const MONGODB_URI of remote) {
    assert.throws(() => loadConfig({ ...dev, MONGODB_URI }), (error) => {
      assert.match(error.message, /MONGODB_URI.*ALLOW_REMOTE_DATABASE/);
      assert.doesNotMatch(error.message, /hidden-word|example\.net/);
      return true;
    });
    assert.ok(loadConfig({ ...dev, MONGODB_URI, ALLOW_REMOTE_DATABASE: 'true' }));
  }
  for (const host of ['127.0.0.1:27019', 'localhost', '[::1]:27017', 'me:secret@localhost:27017', '127.0.0.1:1,localhost:2']) {
    assert.ok(loadConfig({ ...dev, MONGODB_URI: `mongodb://${host}/app?replicaSet=rs0` }));
  }
  assert.ok(loadConfig({ ...valid, APP_ENVIRONMENT: 'staging', REDIS_URL: 'redis://redis', MONGODB_URI: remote[1] }), 'staging has its own database server');
});
