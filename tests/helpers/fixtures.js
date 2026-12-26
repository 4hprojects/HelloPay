import './env.js';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import sharp from 'sharp';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/index.js';
import { connectDatabase } from '../../src/lib/database.js';
import { createUser } from '../../src/modules/auth/auth.service.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';
import { ReceivingAccount } from '../../src/modules/capacity/capacity.model.js';
import { ensureAccount } from '../../src/modules/capacity/capacity.service.js';
import { Payment } from '../../src/modules/payments/payment.model.js';
import { PaymentMethod } from '../../src/modules/providers/method.model.js';
import { createProject, issueCredential } from '../../src/modules/projects/project.service.js';

export const PASSWORD = 'correct horse battery';

/** Start the app on a throwaway database. */
export async function startApp() {
  await connectDatabase(config.mongoUri);
  return createApp();
}

/** Drop the throwaway database and its evidence files. */
export async function stopApp() {
  if (!mongoose.connection.name.startsWith('hellopay_test_')) {
    throw new Error('Refusing to drop a database that is not a test database');
  }
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await rm(config.evidenceDir, { recursive: true, force: true });
}

export async function csrfFrom(agent, path) {
  const page = await agent.get(path);
  return page.text.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

export async function postForm(agent, page, path, fields) {
  const _csrf = await csrfFrom(agent, page); // before post(): cookies attach when the request is built
  return agent.post(path).type('form').send({ ...fields, _csrf });
}

let counter = 0;
export function makeUser(role, projectId = null) {
  counter += 1;
  return createUser({
    email: `user${counter}@example.test`,
    name: `Test ${role}`,
    password: PASSWORD,
    roles: [{ role, projectId }],
  });
}

/** Sign in through the real pages, including MFA enrolment. */
export async function signIn(app, user) {
  const agent = request.agent(app);
  await postForm(agent, '/admin/login', '/admin/login', { email: user.email, password: PASSWORD });
  const setup = await agent.get('/admin/setup');
  const secret = setup.text.match(/id="mfa-secret">([^<]+)</)[1].replaceAll(' ', '');
  const step = currentStep();
  const done = await postForm(agent, '/admin/setup', '/admin/setup', { code: totpCode(secret, step) });
  const recoveryCodes = [...done.text.matchAll(/<li>([A-Z2-7-]{19})<\/li>/g)].map((match) => match[1]);
  return { agent, secret, step, recoveryCodes };
}

const TEST_ACTOR = { actorType: 'system', actorId: 'test' };

/** Create a project with a key. Optional overrides: scopes. */
export async function makeProject({ scopes = ['payments:create', 'payments:read', 'payments:cancel'] } = {}) {
  counter += 1;
  const project = await createProject(
    { slug: `shop-${counter}`, name: `Shop ${counter}`, origins: 'https://shop.example.test', supportEmail: 'help@example.test' },
    TEST_ACTOR,
  );
  // A project needs a method before it can create payments. This one is never available, so nothing can be paid.
  await PaymentMethod.updateOne(
    { provider: 'paypal', currency: 'PHP', environment: 'test' },
    { $setOnInsert: { currency: 'PHP', enabled: true, payeeName: 'HelloPay Test Payee', displayName: 'PayPal', maskedAccount: null }, $addToSet: { projectIds: project._id } },
    { upsert: true },
  );
  const { key, credential } = await issueCredential(project, { label: 'test', scopes }, TEST_ACTOR);
  return { project, key, credential };
}

export const paymentBody = (overrides = {}) => ({
  orderId: `ORDER-${(counter += 1)}`,
  description: 'Finisher bundle',
  amountMinor: 109_900,
  currency: 'PHP',
  customer: { id: 'runner-1', email: 'runner@example.test' },
  returnUrl: 'https://shop.example.test/orders/1',
  ...overrides,
});

export const createViaApi = (app, key, body = paymentBody(), idempotencyKey = `key-${(counter += 1)}-abcdef`) =>
  request(app)
    .post('/api/v1/payments')
    .set('Authorization', `Bearer ${key}`)
    .set('Idempotency-Key', idempotencyKey)
    .send(body);

export async function makeMethods(project) {
  const base = { currency: 'PHP', enabled: true, payeeName: 'HelloPay Test Payee' };
  for (const [provider, displayName, maskedAccount] of [['maribank', 'MariBank', '4321'], ['cimb', 'CIMB', '8765'], ['paypal', 'PayPal', null]]) {
    await PaymentMethod.updateOne(
      { provider, currency: 'PHP', environment: 'test' },
      { $setOnInsert: { ...base, displayName, maskedAccount }, $addToSet: { projectIds: project._id } },
      { upsert: true },
    );
  }
  for (const provider of ['maribank', 'cimb']) {
    const { _id } = await ensureAccount(provider);
    await ReceivingAccount.updateOne({ _id }, { reconciledThrough: new Date(), needsCheck: false }); // banks start closed until checked
  }
}

/** A project with methods and one open payment. `path` is its checkout page. */
export async function makeCheckout(app, overrides) {
  const { project, key } = await makeProject();
  await makeMethods(project);
  const body = paymentBody(overrides);
  const response = await createViaApi(app, key, body);
  const payment = await Payment.findOne({ publicId: response.body.paymentId });
  return { project, key, body, payment, path: new URL(response.body.checkoutUrl).pathname };
}

/** The smallest image that is accepted: quick to prepare when a test does not read it. */
export const smallReceipt = () => receipt('png', { width: 200, height: 200 });

/** A synthetic receipt image: random noise, so every call has a different hash. */
export const receipt = (format = 'png', size = { width: 400, height: 800 }) =>
  sharp(randomBytes(size.width * size.height * 3), { raw: { ...size, channels: 3 } })
    .blur(8)
    .toFormat(format)
    .toBuffer();
