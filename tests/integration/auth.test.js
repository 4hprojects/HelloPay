import { PASSWORD, csrfFrom, makeUser, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';
import { AuditLog, writeAudit } from '../../src/modules/audit/audit.js';
import { checkPassword, checkSecondFactor } from '../../src/modules/auth/auth.service.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';
import { User } from '../../src/modules/auth/user.model.js';

const context = useApp();

test('health endpoints reveal only status', async () => {
  assert.deepEqual((await request(context.app).get('/healthz')).body, { status: 'ok' });
  assert.deepEqual((await request(context.app).get('/readyz')).body, { status: 'ready' });
});

test('a password alone never opens the admin area', async () => {
  const user = await makeUser('super_admin');
  const agent = request.agent(context.app);
  const response = await postForm(agent, '/admin/login', '/admin/login', { email: user.email, password: PASSWORD });
  assert.equal(response.headers.location, '/admin/setup');
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login');
});

test('enrolment signs in, rotates the session and shows ten recovery codes', async () => {
  const user = await makeUser('super_admin');
  const { agent, recoveryCodes } = await signIn(context.app, user);
  assert.equal(recoveryCodes.length, 10);
  const page = await agent.get('/admin');
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  const stored = await User.findById(user._id);
  assert.ok(!JSON.stringify(stored).includes(recoveryCodes[0].replaceAll('-', '')));
});

test('session ID changes at sign-in', async () => {
  const user = await makeUser('support', new mongoose.Types.ObjectId());
  const agent = request.agent(context.app);
  const first = (await agent.get('/admin/login')).headers['set-cookie'][0].split(';')[0];
  const response = await postForm(agent, '/admin/login', '/admin/login', { email: user.email, password: PASSWORD });
  assert.notEqual(response.headers['set-cookie'][0].split(';')[0], first);
  assert.match(response.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
});

test('an authenticator code and a recovery code each work once, even in parallel', async () => {
  const user = await makeUser('super_admin');
  const { secret, step, recoveryCodes } = await signIn(context.app, user);
  assert.equal(await checkSecondFactor(user._id, totpCode(secret, step)), null, 'enrolment code replayed');

  const next = totpCode(secret, currentStep() + 1);
  const codes = await Promise.all([next, next, next].map((code) => checkSecondFactor(user._id, code)));
  assert.equal(codes.filter(Boolean).length, 1);

  await User.updateOne({ _id: user._id }, { failedAttempts: 0 });
  const recovery = await Promise.all([1, 2].map(() => checkSecondFactor(user._id, recoveryCodes[0])));
  assert.equal(recovery.filter(Boolean).length, 1);
});

test('parallel wrong passwords lock the account and the right one is then refused', async () => {
  const user = await makeUser('payment_admin');
  await Promise.all(Array.from({ length: 5 }, () => checkPassword(user.email, 'wrong password!')));
  assert.equal(await checkPassword(user.email, PASSWORD), null);
  await User.updateOne({ _id: user._id }, { lockedUntil: new Date(Date.now() - 1) });
  assert.ok(await checkPassword(user.email, PASSWORD));
});

test('unknown, wrong and object-shaped sign-in details get the same answer', async () => {
  const user = await makeUser('payment_admin');
  const attempt = async (fields) => {
    const response = await postForm(request.agent(context.app), '/admin/login', '/admin/login', fields);
    return [response.status, response.text.match(/role="alert">.*?<\/p>/s)?.[0]];
  };
  const wrong = await attempt({ email: user.email, password: 'wrong password!' });
  assert.equal(wrong[0], 401);
  assert.deepEqual(await attempt({ email: 'nobody@example.test', password: PASSWORD }), wrong);
  assert.deepEqual(await attempt({ 'email[$ne]': 'x', password: PASSWORD }), wrong);
});

test('posts without a valid CSRF token are refused', async () => {
  const response = await request(context.app).post('/admin/login').type('form').send({ email: 'a', password: 'b' });
  assert.equal(response.status, 403);
});

test('T29: a role without permission is denied and audited', async () => {
  const user = await makeUser('payment_admin');
  const { agent } = await signIn(context.app, user);
  assert.equal((await agent.get('/admin/audit')).status, 403);
  assert.equal(await AuditLog.countDocuments({ action: 'access.denied', actorId: String(user._id) }), 1);
});

test('sensitive pages ask for confirmation again after ten minutes', async () => {
  const user = await makeUser('finance_admin');
  const { agent, secret } = await signIn(context.app, user);
  assert.equal((await agent.get('/admin/audit')).status, 200);
  const sessions = mongoose.connection.collection('sessions');
  const record = await sessions.findOne({ session: { $regex: String(user._id) } });
  const data = JSON.parse(record.session);
  data.auth.verifiedAt -= 11 * 60_000;
  await sessions.updateOne({ _id: record._id }, { $set: { session: JSON.stringify(data) } });
  assert.equal((await agent.get('/admin/audit')).headers.location, '/admin/confirm');
  const confirmed = await postForm(agent, '/admin/confirm', '/admin/confirm', {
    password: PASSWORD,
    code: totpCode(secret, currentStep() + 1),
  });
  assert.equal(confirmed.headers.location, '/admin/audit');
  assert.equal((await agent.get('/admin/audit')).status, 200);
});

test('disabling an account ends its open session', async () => {
  const user = await makeUser('super_admin');
  const { agent } = await signIn(context.app, user);
  await User.updateOne({ _id: user._id }, { disabledAt: new Date() });
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login');
});

test('sign out ends the session', async () => {
  const { agent } = await signIn(context.app, await makeUser('super_admin'));
  const token = await csrfFrom(agent, '/admin');
  await agent.post('/admin/logout').type('form').send({ _csrf: token });
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login');
});

test('audit entries cannot be changed or removed', async () => {
  await writeAudit({ actorType: 'system', action: 'test.entry' });
  const entry = await AuditLog.findOne({ action: 'test.entry' });
  entry.action = 'changed';
  await assert.rejects(entry.save(), /append-only/);
  await assert.rejects(entry.deleteOne(), /append-only/);
  await assert.rejects(AuditLog.updateOne({ _id: entry._id }, { action: 'x' }), /append-only/);
  await assert.rejects(AuditLog.deleteMany({}), /append-only/);
  await assert.rejects(AuditLog.bulkWrite([{ deleteOne: { filter: {} } }]), /append-only/);
});

test('scoped roles must name a project and global roles must not', async () => {
  await assert.rejects(makeUser('support'), /Project roles need a project/);
  await assert.rejects(makeUser('super_admin', new mongoose.Types.ObjectId()), /Project roles need a project/);
});
