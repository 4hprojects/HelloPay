import './env.js';
import { rm } from 'node:fs/promises';
import { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/index.js';
import { connectDatabase } from '../../src/lib/database.js';
import { createUser } from '../../src/modules/auth/auth.service.js';
import { currentStep, totpCode } from '../../src/modules/auth/totp.js';

export const PASSWORD = 'correct horse battery';

/** Connect to a throwaway database for this file and drop it afterwards. */
export function useApp() {
  const context = {};
  before(async () => {
    await connectDatabase(config.mongoUri);
    context.app = createApp();
  });
  after(async () => {
    if (!mongoose.connection.name.startsWith('hellopay_test_')) {
      throw new Error('Refusing to drop a database that is not a test database');
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await rm(config.evidenceDir, { recursive: true, force: true });
  });
  return context;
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
