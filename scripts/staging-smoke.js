// Prove that the staging stack works: start it under its own name, pay with a synthetic receipt, back up,
// restore, restart, then remove it. It never touches the real staging stack or its data.
// Usage: npm run staging:smoke
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import sharp from 'sharp';

const folder = await mkdtemp(path.join(os.tmpdir(), 'hellopay-smoke-'));
const envFile = path.join(folder, 'env');
const backups = path.join(folder, 'backups');
const PROJECT = 'hellopay-smoke';
const PORT = 4191;
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLIC = 'https://staging.example.test';
const env = { ...process.env, STAGING_ENV_FILE: envFile, STAGING_PROJECT: PROJECT };
const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7' };

function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.slice(0, 4).join(' ')} failed\n${`${result.stdout}${result.stderr}`.slice(-900)}`);
  }
  return result;
}
const staging = (...args) => run('bash', ['scripts/staging.sh', ...args]).stdout.trim();
const compose = (args, options) => run('docker', ['compose', '--env-file', envFile, '-p', PROJECT, '-f', 'compose.staging.yml', ...args], options);
const inside = (service, script) => compose(['exec', '-T', service, 'node', '-e', script], { allowFailure: true }).status;

const started = Date.now();
const pass = (text) => console.log(`ok ${((Date.now() - started) / 1000).toFixed(0).padStart(3)} s  ${text}`);
function check(value, text) {
  if (!value) {
    throw new Error(`Not true: ${text}`);
  }
  pass(text);
}
async function call(target, options = {}, expected = 200) {
  const response = await fetch(`${BASE}${target}`, { redirect: 'manual', ...options, headers: { ...forwarded, ...options.headers } });
  const body = await response.text();
  if (response.status !== expected) {
    throw new Error(`${options.method ?? 'GET'} ${target.split('/')[1]} answered ${response.status}, expected ${expected}: ${body.slice(0, 200)}`);
  }
  return { body, headers: response.headers };
}

let failed = null;
try {
  staging('init', PUBLIC);
  check(((await stat(envFile)).mode & 0o777) === 0o600, 'secrets file is readable only by its owner');
  const settings = (await readFile(envFile, 'utf8'))
    .replace(/^STAGING_PORT=.*/m, `STAGING_PORT=${PORT}`)
    .replace(/^STAGING_DATABASE=.*/m, 'STAGING_DATABASE=hellopay_smoke')
    .replace(/^STAGING_BACKUP_DIR=.*/m, `STAGING_BACKUP_DIR=${backups}`);
  await writeFile(envFile, settings);
  run('mkdir', ['-p', backups]);
  await chmod(folder, 0o755);
  await chmod(backups, 0o777); // the container user may differ from the user who runs this test
  staging('build');
  staging('up');
  check((await call('/readyz')).body.includes('ready'), 'all services started and the web server is ready');

  const seed = compose(['run', '--rm', '-T', '--no-deps', '-v', `${path.resolve('scripts/staging-smoke-seed.js')}:/app/scripts/seed.js:ro`, 'web', 'node', 'scripts/seed.js']);
  const { key, method } = JSON.parse(seed.stdout.trim().split('\n').at(-1));
  const authorization = `Bearer ${key}`;

  const login = await call('/admin/login');
  check(/;\s*Secure/i.test(login.headers.get('set-cookie') ?? ''), 'sign-in cookie is sent only over HTTPS');
  const created = JSON.parse((await call('/api/v1/payments', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', 'idempotency-key': 'staging-smoke-1' },
    body: JSON.stringify({ orderId: 'SMOKE-1', description: 'Smoke test', amountMinor: 109_900, currency: 'PHP', customer: { id: 'c1', email: 'c1@example.com' }, returnUrl: `${PUBLIC}/` }),
  }, 201)).body);
  check(created.checkoutUrl.startsWith(`${PUBLIC}/checkout/`), 'checkout links use the public address');
  const checkout = new URL(created.checkoutUrl).pathname;
  await call(`${checkout}/method`, { method: 'POST', body: new URLSearchParams({ method }) }, 303);
  const form = new FormData();
  form.append('reference', 'SMOKE 0001');
  // Almost the largest photo that is allowed: unpacked it is bigger than the container's temporary space.
  const photo = await sharp('tests/fixtures/receipts/failed.png').resize(4900, 8000, { fit: 'fill' }).jpeg().toBuffer();
  form.append('proof', new Blob([photo], { type: 'image/jpeg' }), 'receipt.jpg');
  await call(`${checkout}/proofs`, { method: 'POST', headers: { accept: 'application/json' }, body: form }, 201);
  const status = async () => JSON.parse((await call(`/api/v1/payments/${created.paymentId}/status`, { headers: { authorization } })).body).status;
  let state = await status();
  for (let tries = 0; state === 'proof_submitted' && tries < 60; tries += 1) {
    await sleep(500);
    state = await status();
  }
  check(!['proof_submitted', 'awaiting_payment', 'verified'].includes(state), `the worker read a 39-megapixel receipt, and the payment is ${state}`);

  const reach = "fetch('https://registry.npmjs.org/',{signal:AbortSignal.timeout(4000)}).then(()=>process.exit(0),()=>process.exit(7))";
  check(inside('worker', reach) === 7, 'the receipt worker cannot reach the internet');
  check(inside('notifier', reach) === 0, 'the notifier can');
  check(inside('web', "require('fs').writeFileSync('/app/x','')") !== 0, 'program files cannot be changed');
  const open = compose(['exec', '-T', 'mongo', 'mongosh', '--quiet', '--eval', 'db.getSiblingDB("hellopay_smoke").payments.countDocuments()'], { allowFailure: true });
  check(open.status !== 0, 'the database refuses access without a password');

  const scheduled = compose(['logs', '--no-log-prefix', 'backup']).stdout;
  check(/backup finished: hellopay_smoke-/.test(scheduled) && !scheduled.includes('FAILED'), 'the scheduled job made its first backup by itself');
  const file = staging('backup').split('\n').at(-1);
  check(/^hellopay_smoke-.*\.archive\.gz\.enc$/.test(file), 'an encrypted backup was made and read back');
  pass(staging('restore-test').split('\n').at(-1));
  // Ten old backups: the seven newest of all stay, and so does everything younger than the limit.
  compose(['exec', '-T', 'backup', 'bash', '-c', 'cd /backups; for d in 01 02 03 04 05 06 07 08 09 10; do n=hellopay_smoke-202601${d}T000000Z; for e in archive.gz.enc archive.gz.enc.sha256 evidence.tar.enc; do touch -d 2026-01-$d $n.$e; done; done; touch -d 2026-01-01 other_file']);
  staging('backup');
  const left = compose(['exec', '-T', 'backup', 'ls', '/backups']).stdout.trim().split('\n');
  const sets = left.filter((name) => name.endsWith('.sha256'));
  check(sets.length === 7 && sets.includes(`${file}.sha256`) && left.includes('other_file') && !left.some((name) => name.includes('20260101')), 'old backups are removed, the seven newest and unknown files stay');
  // A dump that fails must be reported and must leave nothing that looks like a backup.
  const listing = () => compose(['exec', '-T', 'backup', 'ls', '/backups']).stdout;
  const before = listing();
  const broken = compose(['exec', '-T', '-e', 'BACKUP_URI=mongodb://nobody:wrong@mongo:27017/hellopay_smoke?authSource=admin', 'backup', 'bash', '/ops/backup.sh', 'once'], { allowFailure: true });
  check(broken.status !== 0 && listing() === before, 'a failed backup is reported and leaves no file');

  staging('restore', path.join(backups, file), 'hellopay_smoke_restored');
  const secondEnv = (await readFile(envFile, 'utf8')).replace(/^STAGING_DATABASE=.*/m, 'STAGING_DATABASE=hellopay_smoke_restored');
  staging('down');
  await writeFile(envFile, secondEnv);
  staging('up');
  check((await status()) === state, 'after a full stop, the stack runs on the restored copy with the same payment');

  const [current] = (await readFile(envFile, 'utf8')).match(/^STAGING_TAG=.*/m);
  run('docker', ['tag', `hellopay:${current.split('=')[1]}`, 'hellopay:smoke-older']);
  staging('up', 'smoke-older');
  check(compose(['images', 'web', '--format', 'json']).stdout.includes('smoke-older') && (await status()) === state, 'an older image can be selected again, and the data stays');

  const usage = run('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}', ...compose(['ps', '-q']).stdout.trim().split('\n')]).stdout;
  console.log(`\nMemory now:\n${usage}`);
  const restarts = run('docker', ['inspect', '--format', '{{.RestartCount}} {{.State.OOMKilled}}', ...compose(['ps', '-q']).stdout.trim().split('\n')]).stdout;
  check(restarts.trim().split('\n').every((line) => line === '0 false'), 'no container crashed or ran out of memory');
} catch (error) {
  failed = error;
  console.error(compose(['logs', '--tail', '25'], { allowFailure: true }).stdout.slice(-3000));
} finally {
  compose(['down', '--volumes', '--timeout', '5'], { allowFailure: true });
  run('docker', ['image', 'rm', 'hellopay:smoke-older'], { allowFailure: true });
  // The backup files belong to the container user, so let a container remove them.
  run('docker', ['run', '--rm', '--network', 'none', '-v', `${folder}:/clean`, 'redis:7-alpine', 'sh', '-c', 'rm -rf /clean/backups'], { allowFailure: true });
  await rm(folder, { recursive: true, force: true });
}
console.log(failed ? `FAILED\n${failed.message}` : 'PASSED: staging starts, takes a synthetic payment, backs up and restores');
process.exit(failed ? 1 : 0);
