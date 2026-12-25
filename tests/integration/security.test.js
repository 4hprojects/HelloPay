// Sweeps over every admin route, so a new route without a guard fails here.
import { makeCheckout, makeUser, csrfFrom, signIn, useApp } from '../helpers/app.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { grantRole } from '../../src/modules/auth/auth.service.js';
import { AuditLog } from '../../src/modules/audit/audit.js';

const context = useApp();
const MOUNTS = {
  'auth/admin.routes.js': '', 'auth/account.admin.js': '/account', 'auth/staff.admin.js': '/staff', 'projects/project.admin.js': '/projects', 'capacity/capacity.admin.js': '/limits', 'providers/method.admin.js': '/methods',
  'payments/payment.admin.js': '/payments', 'review/review.admin.js': '/payments', 'webhooks/webhook.admin.js': '/updates', 'email/email.admin.js': '/emails',
  'reports/report.admin.js': '/reports', 'monitoring/health.admin.js': '/health',
};
const PUBLIC = ['/login', '/code', '/setup'];
const SAMPLE = { bank: 'maribank', provider: 'maribank', kind: 'payments', attempt: '1' };

/** Every route declared in the admin files, with sample values filled in. */
async function adminRoutes(paymentId) {
  const files = (await readdir('src/modules', { recursive: true })).filter((file) => /admin(\.routes)?\.js$/.test(file));
  assert.deepEqual(files.sort(), Object.keys(MOUNTS).sort(), 'a new admin file must be added to this sweep');
  const routes = [];
  for (const file of files) {
    const source = await readFile(`src/modules/${file}`, 'utf8');
    for (const [, method, path] of source.matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)) {
      const queue = file.startsWith('review/') && path === '/';
      const full = `${queue ? '/review' : MOUNTS[file]}${path}`.replace(/(.)\/$/, '$1');
      const url = full.replace(/:(\w+)/g, (_match, name) => SAMPLE[name] ?? (full.startsWith('/payments') && name === 'id' ? paymentId : '6b2d0c058d54e7456b17209d'));
      routes.push({ method, url: `/admin${url === '/' ? '' : url}`, name: `${method} ${full}`, open: PUBLIC.includes(full) });
    }
  }
  assert.ok(routes.length > 45, `only ${routes.length} routes found`);
  return routes;
}

test('no admin page or action works without signing in', async () => {
  const { payment } = await makeCheckout(context.app);
  const agent = request.agent(context.app);
  const _csrf = await csrfFrom(agent, '/admin/login');
  for (const route of (await adminRoutes(payment.publicId)).filter((item) => !item.open)) {
    const response = route.method === 'get' ? await agent.get(route.url) : await agent[route.method](route.url).type('form').send({ _csrf });
    assert.deepEqual([response.status, response.headers.location], [303, '/admin/login'], route.name);
  }
});

test('no admin action works without the page token, whatever the role', async () => {
  const { payment } = await makeCheckout(context.app);
  const user = await makeUser('super_admin');
  await grantRole(user.email, 'finance_admin');
  await grantRole(user.email, 'payment_admin');
  const { agent } = await signIn(context.app, user);
  for (const route of (await adminRoutes(payment.publicId)).filter((item) => item.method !== 'get')) {
    const response = await agent[route.method](route.url).type('form').send({ reason: 'A reason that is long enough' });
    assert.equal(response.status, 403, route.name);
    assert.match(response.text, /This page has expired/, route.name);
  }
});

test('support sees masked payments of its own project and nothing else', async () => {
  const own = await makeCheckout(context.app);
  const other = await makeCheckout(context.app);
  const { agent } = await signIn(context.app, await makeUser('support', own.project._id));
  const _csrf = await csrfFrom(agent, '/admin/confirm');
  const allowed = ['get /', 'get /confirm', 'post /confirm', 'post /logout', 'get /account', 'post /account/password', 'post /account/recovery-codes', 'post /account/authenticator', 'get /payments', 'get /payments/:id'];
  const denied = [];
  for (const route of (await adminRoutes(own.payment.publicId)).filter((item) => !item.open && !allowed.includes(item.name))) {
    const response = route.method === 'get' ? await agent.get(route.url) : await agent[route.method](route.url).type('form').send({ _csrf });
    assert.equal(response.status, 403, route.name);
    denied.push(route.name);
  }
  assert.ok((await AuditLog.countDocuments({ action: 'access.denied' })) >= denied.length, 'each refusal is audited');
  const page = await agent.get(`/admin/payments/${own.payment.publicId}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, new RegExp(own.payment.customer.email));
  assert.equal((await agent.get(`/admin/payments/${other.payment.publicId}`)).status, 404);
  assert.doesNotMatch((await agent.get('/admin/payments')).text, new RegExp(other.payment.publicId));
});

test('every kind of page carries the protective headers', async () => {
  const { path } = await makeCheckout(context.app);
  for (const url of ['/', '/admin/login', path, '/missing', '/api/v1/payments/x', '/healthz']) {
    const { headers } = await request(context.app).get(url);
    assert.match(headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/, url);
    assert.equal(headers['x-content-type-options'], 'nosniff', url);
    assert.equal(headers['referrer-policy'], 'same-origin', url);
    assert.equal(headers['x-powered-by'], undefined, url);
  }
  for (const url of ['/admin/login', path, '/api/v1/payments/x']) {
    assert.equal((await request(context.app).get(url)).headers['cache-control'], 'no-store', url);
  }
});

test('T30: without Redis, limited pages say so and nothing slips through unlimited', async () => {
  const { path } = await makeCheckout(context.app);
  const gone = () => Promise.reject(new Error('Connection is closed.'));
  const app = createApp({ redis: { call: gone, ping: gone } });
  for (const url of [path, '/api/v1/payments/x']) {
    const response = await request(app).get(url);
    assert.equal(response.status, 503, url);
    assert.match(response.text, /not available right now/);
  }
  assert.equal((await request(app).get('/readyz')).status, 503);
  assert.equal((await request(app).get('/healthz')).status, 200);
});
