import '../helpers/env.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { decrypt, encrypt } from '../../src/lib/crypto.js';
import { redact } from '../../src/lib/logger.js';
import { can, projectFilter } from '../../src/modules/auth/roles.js';
import { base32Encode, matchTotp, totpCode } from '../../src/modules/auth/totp.js';

test('TOTP matches the RFC 6238 SHA-1 vectors', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']]) {
    assert.equal(totpCode(secret, Math.floor(seconds / 30)), code);
  }
  assert.equal(matchTotp(secret, '287082', 59_000 + 30_000), 1);
  assert.equal(matchTotp(secret, '287082', 59_000 + 90_000), null);
});

test('encryption detects tampering and use for another purpose', () => {
  const sealed = encrypt('secret value', 'a');
  assert.equal(decrypt(sealed, 'a'), 'secret value');
  assert.throws(() => decrypt(sealed, 'b'));
  const parts = sealed.split('.');
  parts[3] = Buffer.from('other bytes!').toString('base64url');
  assert.throws(() => decrypt(parts.join('.'), 'a'));
});

test('redaction covers nested sensitive keys', () => {
  assert.deepEqual(redact({ a: [{ Password: 'x', ok: 1 }], checkoutUrl: 'u' }), {
    a: [{ Password: '[REDACTED]', ok: 1 }],
    checkoutUrl: '[REDACTED]',
  });
});

test('role scope: global roles see all, project roles only their project, no role sees none', () => {
  const projectId = new mongoose.Types.ObjectId();
  const user = (role, id = null) => ({ roles: role ? [{ role, projectId: id }] : [] });
  assert.deepEqual(projectFilter(user('finance_admin'), 'payments.read'), {});
  assert.deepEqual(projectFilter(user('project_admin', projectId), 'payments.read'), { projectId: { $in: [projectId] } });
  assert.deepEqual(projectFilter(user(null), 'payments.read'), { projectId: { $in: [] } });
  assert.deepEqual(projectFilter(user('project_admin'), 'payments.read'), { projectId: { $in: [] } });
  assert.equal(can(user('super_admin'), 'payments.decide'), false);
  assert.equal(can(user('payment_admin'), 'methods.manage'), false);
});
