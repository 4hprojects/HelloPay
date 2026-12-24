import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';

const template = await readFile('.env.example', 'utf8');
const content = template
  .replace(/^SESSION_SECRET=$/m, `SESSION_SECRET=${randomBytes(48).toString('base64url')}`)
  .replace(/^ENCRYPTION_KEY=$/m, `ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`)
  .replace(/^BACKUP_PASSPHRASE=$/m, `BACKUP_PASSPHRASE=${randomBytes(32).toString('base64url')}`);
const existing = await readFile('.env', 'utf8').catch((error) => {
  if (error.code === 'ENOENT') {
    return '';
  }
  throw error;
});
if (existing.trim()) {
  console.log('.env already has content; left unchanged.');
} else {
  await writeFile('.env', content);
  await chmod('.env', 0o600);
  console.log('Wrote .env with new random secrets.');
}
