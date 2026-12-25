import { PASSWORD, csrfFrom, makeProject, makeUser, postForm, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import request from 'supertest';
import { AuditLog } from '../../src/modules/audit/audit.js';
import { checkPassword } from '../../src/modules/auth/auth.service.js';
import { addRole, addStaff, disableStaff, enableStaff, removeRole, resetSignIn, resetSignInLocally, signOutEverywhere } from '../../src/modules/auth/staff.service.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';
import { User } from '../../src/modules/auth/user.model.js';

const context = useApp();
const reload = (user) => User.findById(user._id);
const ok = { reason: 'Asked for in person', confirm: async () => true };
const actorFor = (user) => ({ actorType: 'user', actorId: String(user._id) });
/** An account that has signed in before. */
async function active(role = 'super_admin') {
  const user = await makeUser(role);
  await User.updateOne({ _id: user._id }, { 'mfa.enabledAt': new Date(), 'mfa.secret': 'x' });
  return user;
}

beforeEach(() => User.collection.deleteMany({}));

test('R06: turning an account off ends its open session and its sign-in, and turning it on restores it', async () => {
  const boss = await active();
  const person = await makeUser('payment_admin');
  const { agent } = await signIn(context.app, person);
  assert.equal((await agent.get('/admin')).status, 200);
  await disableStaff(person._id, ok, actorFor(boss));
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login');
  assert.equal(await checkPassword(person.email, PASSWORD), null);
  await assert.rejects(disableStaff(person._id, ok, actorFor(boss)), { code: 'ALREADY_DISABLED' });
  await enableStaff(person._id, ok, actorFor(boss));
  assert.ok(await checkPassword(person.email, PASSWORD));
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login', 'the old session stays ended');
  const entry = await AuditLog.findOne({ action: 'user.disable', entityId: String(person._id) });
  assert.deepEqual([entry.actorId, entry.reason], [String(boss._id), ok.reason]);
});

test('R06: the last Super Admin who can sign in stays, even when two are removed at the same moment', async () => {
  const [one, two] = [await active(), await active()];
  await makeUser('super_admin'); // never signed in, so not a way back in
  const both = await Promise.allSettled([disableStaff(one._id, ok, actorFor(two)), disableStaff(two._id, ok, actorFor(one))]);
  assert.deepEqual(both.map((item) => item.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(both.find((item) => item.status === 'rejected').reason.code, 'LAST_SUPER_ADMIN');

  const left = await User.findOne({ disabledAt: null, 'mfa.enabledAt': { $ne: null } });
  await assert.rejects(removeRole(left._id, { ...ok, role: 'super_admin' }, actorFor(left)), { code: 'LAST_SUPER_ADMIN' });
  const other = left._id.equals(one._id) ? two : one;
  await assert.rejects(resetSignIn(left._id, ok, actorFor(other)), { code: 'LAST_SUPER_ADMIN' });
  assert.equal((await reload(left)).roles.length, 1);
});

test('R06: roles are added and removed one by one, and project roles need a real project', async () => {
  const boss = await active();
  const person = await makeUser('payment_admin');
  const { project } = await makeProject();
  const change = (work, extra) => work(person._id, { ...ok, ...extra }, actorFor(boss));
  for (const [extra, code] of [[{ role: 'owner' }, 'ROLE_REQUIRED'], [{ role: { $ne: '' } }, 'ROLE_REQUIRED'], [{ role: 'support' }, 'PROJECT_REQUIRED'], [{ role: 'support', projectId: String(boss._id) }, 'PROJECT_REQUIRED'], [{ role: 'payment_admin' }, 'ROLE_EXISTS']]) {
    await assert.rejects(change(addRole, extra), { code });
  }
  await change(addRole, { role: 'support', projectId: String(project._id) });
  await change(addRole, { role: 'finance_admin', projectId: String(project._id) });
  assert.deepEqual((await reload(person)).roles.map((grant) => [grant.role, String(grant.projectId)]), [['payment_admin', 'null'], ['support', String(project._id)], ['finance_admin', 'null']]);
  await change(removeRole, { role: 'payment_admin', projectId: '' });
  await assert.rejects(change(removeRole, { role: 'payment_admin' }), { code: 'ROLE_MISSING' });
  await change(removeRole, { role: 'support', projectId: String(project._id) });
  assert.deepEqual((await reload(person)).roles.map((grant) => grant.role), ['finance_admin']);
});

test('every change needs a reason and a code, and a bad form does not use up the code', async () => {
  const boss = await active();
  const person = await makeUser('payment_admin');
  let asked = 0;
  const confirm = async () => { asked += 1; return false; };
  await assert.rejects(disableStaff(person._id, { reason: 'no', confirm }, actorFor(boss)), { code: 'REASON_REQUIRED' });
  await assert.rejects(addStaff({ email: 'broken', name: 'A', role: 'support', reason: ok.reason, confirm }, actorFor(boss)), { code: 'INVALID_EMAIL' });
  await assert.rejects(addStaff({ email: person.email.toUpperCase(), name: 'A', role: 'finance_admin', reason: ok.reason, confirm }, actorFor(boss)), { code: 'EMAIL_USED' });
  assert.equal(asked, 0);
  await assert.rejects(signOutEverywhere(person._id, { reason: ok.reason, confirm }, actorFor(boss)), { code: 'CODE_REQUIRED' });
  assert.equal(asked, 1);
  await assert.rejects(disableStaff(boss._id, ok, actorFor(boss)), { code: 'OWN_ACCOUNT' });
  await assert.rejects(resetSignIn(boss._id, ok, actorFor(boss)), { code: 'OWN_ACCOUNT' });
});

test('R06: through the pages, a new person must choose a password before anything else', async () => {
  const boss = await makeUser('super_admin');
  const { agent, secret, step } = await signIn(context.app, boss);
  const added = await postForm(agent, '/admin/staff', '/admin/staff', { name: 'New <b>Person</b>', email: 'new@example.test', role: 'payment_admin', projectId: '', reason: 'Starts today', code: totpCode(secret, step + 1) });
  assert.equal(added.status, 200);
  const password = added.text.match(/id="issued-password">([^<]+)</)[1];
  assert.doesNotMatch((await agent.get('/admin/staff')).text, new RegExp(password));
  assert.match(added.text, /New &lt;b&gt;Person/);
  assert.doesNotMatch(JSON.stringify(await AuditLog.find()), new RegExp(`${password}|new@example`));

  const newcomer = request.agent(context.app);
  await postForm(newcomer, '/admin/login', '/admin/login', { email: 'new@example.test', password });
  const key = (await newcomer.get('/admin/setup')).text.match(/id="mfa-secret">([^<]+)</)[1].replaceAll(' ', '');
  await postForm(newcomer, '/admin/setup', '/admin/setup', { code: totpCode(key, currentStep()) });
  for (const page of ['/admin', '/admin/payments', '/admin/confirm']) {
    assert.equal((await newcomer.get(page)).headers.location, '/admin/account', page);
  }
  const change = (fields) => postForm(newcomer, '/admin/account', '/admin/account/password', { current: password, password: 'my own long sentence', repeat: 'my own long sentence', ...fields });
  assert.match((await change({ repeat: 'something else' })).text, /not the same/);
  assert.match((await change({ password: 'short', repeat: 'short' })).text, /12 to 128/);
  assert.equal((await change({ code: totpCode(key, currentStep() + 1) })).headers.location, '/admin/account?saved=1');
  assert.equal((await newcomer.get('/admin')).status, 200);
});

test('R06: changing a password ends other sessions, and a lost authenticator is replaced with a recovery code', async () => {
  const user = await makeUser('finance_admin');
  const { agent, secret, step, recoveryCodes } = await signIn(context.app, user);
  const other = request.agent(context.app);
  await postForm(other, '/admin/login', '/admin/login', { email: user.email, password: PASSWORD });
  await postForm(other, '/admin/code', '/admin/code', { code: recoveryCodes[0] });
  assert.equal((await other.get('/admin')).status, 200);

  const fields = { current: PASSWORD, password: 'another long sentence', repeat: 'another long sentence', code: totpCode(secret, step + 1) };
  assert.equal((await postForm(agent, '/admin/account', '/admin/account/password', { ...fields, current: 'wrong' })).status, 422);
  assert.equal((await postForm(agent, '/admin/account', '/admin/account/password', fields)).status, 303);
  assert.equal((await other.get('/admin')).headers.location, '/admin/login');
  assert.equal((await agent.get('/admin')).status, 200);

  const renewed = await postForm(agent, '/admin/account', '/admin/account/recovery-codes', { code: recoveryCodes[1] });
  const codes = [...renewed.text.matchAll(/<li>([A-Z2-7-]{19})<\/li>/g)].map((match) => match[1]);
  assert.equal(codes.length, 10);
  assert.equal((await postForm(agent, '/admin/account', '/admin/account/authenticator', { current: fields.password, code: recoveryCodes[2] })).status, 422, 'old codes stopped');
  const moved = await postForm(agent, '/admin/account', '/admin/account/authenticator', { current: fields.password, code: codes[0] });
  assert.equal(moved.headers.location, '/admin/setup');
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login', 'not signed in until the new one works');
  const fresh = (await agent.get('/admin/setup')).text.match(/id="mfa-secret">([^<]+)</)[1].replaceAll(' ', '');
  assert.notEqual(fresh, secret);
  assert.equal((await postForm(agent, '/admin/setup', '/admin/setup', { code: totpCode(fresh) })).status, 200);
});

test('R06: a reset replaces password and authenticator together, also from the command line', async () => {
  const boss = await active();
  const person = await makeUser('support', (await makeProject()).project._id);
  const { agent } = await signIn(context.app, person);
  const { password } = await resetSignIn(person._id, ok, actorFor(boss));
  assert.equal((await agent.get('/admin')).headers.location, '/admin/login');
  assert.equal(await checkPassword(person.email, PASSWORD), null);
  assert.ok(await checkPassword(person.email, password));
  const after = await reload(person);
  assert.deepEqual([after.mfa.enabledAt, after.mfa.secret, after.mustChangePassword], [null, null, true]);

  const local = await resetSignInLocally(boss.email.toUpperCase());
  assert.ok(await checkPassword(boss.email, local.password), 'the only Super Admin can be helped on the server');
  assert.equal(await AuditLog.countDocuments({ action: 'user.reset_sign_in', actorType: 'system', entityId: String(boss._id) }), 1);
  await assert.rejects(resetSignInLocally('nobody@example.test'), { code: 'NOT_FOUND' });
});

test('only a Super Admin opens Staff, and everybody has an account page', async () => {
  const { agent } = await signIn(context.app, await makeUser('finance_admin'));
  assert.equal((await agent.get('/admin/staff')).status, 403);
  assert.equal((await agent.get('/admin/account')).status, 200);
  const _csrf = await csrfFrom(agent, '/admin/account');
  assert.equal((await agent.post(`/admin/staff/${(await makeUser('payment_admin'))._id}/disable`).type('form').send({ _csrf })).status, 403);
});
