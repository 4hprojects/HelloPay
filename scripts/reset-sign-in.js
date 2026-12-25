// Usage: npm run admin:reset -- <email>. For a Super Admin who lost the password or authenticator.
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { resetSignInLocally } from '../src/modules/auth/staff.service.js';

const [email] = process.argv.slice(2);
if (!email) {
  console.error('Usage: npm run admin:reset -- <email>');
  process.exit(1);
}
await connectDatabase(config.mongoUri);
try {
  const { person, password } = await resetSignInLocally(email);
  console.log(`${person.email} is signed out everywhere.\nNew password (shown once): ${password}`);
  console.log(`Sign in at ${config.baseUrl}/admin/login, set up an authenticator app, and choose your own password.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
