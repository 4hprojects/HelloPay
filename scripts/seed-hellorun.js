// Register HelloRun's shop as a local sandbox project and write the settings its .env.development needs.
import { access, writeFile } from 'node:fs/promises';
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { Project } from '../src/modules/projects/project.model.js';
import { createProject, issueCredential } from '../src/modules/projects/project.service.js';
import { PaymentMethod } from '../src/modules/providers/method.model.js';
import { configureWebhook, rotateSecret } from '../src/modules/webhooks/webhook.service.js';

const ORIGIN = 'http://localhost:3001';
const FILE = 'var/hellorun.env';

if (config.environment !== 'development') {
  throw new Error('Demo data is for development only');
}
if (await access(FILE).then(() => true, () => false)) {
  throw new Error(`${FILE} already exists. Delete it first to issue a new key and secret.`);
}
const actor = { actorType: 'system', actorId: 'seed-hellorun' };
await connectDatabase(config.mongoUri);
const project =
  (await Project.findOne({ environment: config.environment, slug: 'hellorun-shop' })) ??
  (await createProject({ slug: 'hellorun-shop', name: 'HelloRun Shop', origins: ORIGIN, supportEmail: 'support@example.com' }, actor));
const { matchedCount } = await PaymentMethod.updateMany(
  { environment: config.environment, provider: { $in: ['maribank', 'cimb'] } },
  { $addToSet: { projectIds: project._id } },
);
if (matchedCount === 0) {
  throw new Error('Run npm run seed:demo first: it creates the sample payment methods.');
}
const reason = 'Local HelloRun pilot';
const secret =
  (await configureWebhook(project._id, { url: `${ORIGIN}/webhooks/hellopay`, reason }, actor)) ?? (await rotateSecret(project._id, { reason }, actor));
const { key } = await issueCredential(project, { label: 'hellorun local', scopes: ['payments:create', 'payments:read', 'payments:cancel'] }, actor);
await writeFile(
  FILE,
  [`HELLOPAY_SHOP_ENABLED=true`, `HELLOPAY_API_URL=${config.baseUrl}`, `HELLOPAY_API_KEY=${key}`, 'HELLOPAY_PROJECT_ID=hellorun-shop', `HELLOPAY_WEBHOOK_SECRETS=${secret}`, ''].join('\n'),
  { mode: 0o600 },
);
await disconnectDatabase();
console.log(`HelloRun Shop is registered. Copy the lines of ${FILE} into HelloRun's .env.development.`);
