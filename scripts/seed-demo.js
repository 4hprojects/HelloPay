// Create a fictional project, sample payment methods and a project key for local testing.
import { mkdir, writeFile } from 'node:fs/promises';
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { Project } from '../src/modules/projects/project.model.js';
import { createProject, issueCredential } from '../src/modules/projects/project.service.js';
import { PaymentMethod } from '../src/modules/providers/method.model.js';

if (config.environment !== 'development') {
  throw new Error('Demo data is for development only');
}
const actor = { actorType: 'system', actorId: 'seed-demo' };
await connectDatabase(config.mongoUri);
const project =
  (await Project.findOne({ environment: config.environment, slug: 'demo-store' })) ??
  (await createProject({ slug: 'demo-store', name: 'Demo Store', origins: config.baseUrl, supportEmail: 'support@example.com' }, actor));
for (const [provider, displayName, maskedAccount] of [['maribank', 'MariBank', '0000'], ['cimb', 'CIMB', '1111'], ['paypal', 'PayPal', null]]) {
  await PaymentMethod.updateOne(
    { environment: config.environment, provider, currency: 'PHP' },
    { $setOnInsert: { displayName, maskedAccount, payeeName: 'Sample Payee', enabled: true }, $addToSet: { projectIds: project._id } },
    { upsert: true },
  );
}
const { key } = await issueCredential(project, { label: 'local demo', scopes: ['payments:create', 'payments:read', 'payments:cancel'] }, actor);
await mkdir('var', { recursive: true });
await writeFile('var/demo-key', key, { mode: 0o600 });
await disconnectDatabase();
console.log('Demo Store is ready. Start the app, then run: npm run demo:checkout');
