// Runs inside the smoke test's own web container: a fictional project, one open bank and a key.
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { ensureAccount, reconcile } from '../src/modules/capacity/capacity.service.js';
import { createProject, issueCredential } from '../src/modules/projects/project.service.js';
import { PaymentMethod } from '../src/modules/providers/method.model.js';

if (!new URL(config.mongoUri).pathname.startsWith('/hellopay_smoke')) {
  throw new Error('Only for the smoke test database');
}
const actor = { actorType: 'system', actorId: 'staging-smoke' };
await connectDatabase(config.mongoUri);
const project = await createProject({ slug: 'smoke-shop', name: 'Smoke Shop', origins: config.baseUrl, supportEmail: 'support@example.com' }, actor);
const method = await PaymentMethod.create({ environment: config.environment, provider: 'maribank', currency: 'PHP', displayName: 'MariBank', maskedAccount: '0000', payeeName: 'Sample Payee', enabled: true, projectIds: [project._id] });
await ensureAccount('maribank');
await reconcile('maribank', { coveredThrough: new Date(), statementGrossMinor: 0 }, actor, new Date());
const { key } = await issueCredential(project, { label: 'smoke', scopes: ['payments:create', 'payments:read'] }, actor);
await disconnectDatabase();
console.log(JSON.stringify({ key, method: String(method._id) }));
