// Create a fictional project, sample payment methods and a project key for local testing.
import { access, mkdir, writeFile } from 'node:fs/promises';
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { BankTransaction } from '../src/modules/capacity/capacity.model.js';
import { ensureAccount, reconcile } from '../src/modules/capacity/capacity.service.js';
import { nextPeriodStart, periodKeyOf } from '../src/modules/capacity/period.js';
import { Project } from '../src/modules/projects/project.model.js';
import { createProject, issueCredential } from '../src/modules/projects/project.service.js';
import { configureWebhook, rotateSecret } from '../src/modules/webhooks/webhook.service.js';
import { DEMO_SECRET_FILE, DEMO_WEBHOOK_URL } from './demo-store.js';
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
// Fictional bank checks, so that checkout opens. They go stale after 24 hours: run this again.
for (const provider of ['maribank', 'cimb']) {
  const now = new Date();
  const account = await ensureAccount(provider);
  const totalUpTo = async (time) => {
    const credits = await BankTransaction.find({ accountId: account._id, direction: 'in', voidedAt: null, periodKey: periodKeyOf(time), receiptAt: { $lte: time } }).lean();
    return credits.reduce((sum, credit) => sum + credit.amountMinor, 0);
  };
  // Finish any earlier month first, one month at a time, exactly as a person must.
  let through = account.reconciledThrough;
  while (through && periodKeyOf(through) < periodKeyOf(now)) {
    const next = nextPeriodStart(periodKeyOf(through));
    const monthEnd = new Date(next - 1);
    if (monthEnd > through) {
      await reconcile(provider, { coveredThrough: monthEnd, statementGrossMinor: await totalUpTo(monthEnd) }, actor, now);
    }
    through = next;
  }
  await reconcile(provider, { coveredThrough: now, statementGrossMinor: await totalUpTo(now) }, actor, now);
}
const { key } = await issueCredential(project, { label: 'local demo', scopes: ['payments:create', 'payments:read', 'payments:cancel'] }, actor);
await mkdir('var', { recursive: true });
await writeFile('var/demo-key', key, { mode: 0o600 });
// The signing secret is shown only once, so replace it when this machine no longer has it.
const reason = 'Local demo receiver';
let secret = await configureWebhook(project._id, { url: DEMO_WEBHOOK_URL, reason }, actor);
if (!secret && !(await access(DEMO_SECRET_FILE).then(() => true, () => false))) {
  secret = await rotateSecret(project._id, { reason }, actor);
}
if (secret) {
  await writeFile(DEMO_SECRET_FILE, secret, { mode: 0o600 });
}
await disconnectDatabase();
console.log('Demo Store is ready. Start the app, then run: npm run demo:checkout');
