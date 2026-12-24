// Usage: npm run admin:grant -- <email> <super_admin|payment_admin|finance_admin>
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { grantRole } from '../src/modules/auth/auth.service.js';
import { PROJECT_SCOPED_ROLES, ROLE_PERMISSIONS } from '../src/modules/auth/roles.js';

const [email, role] = process.argv.slice(2);
if (!email || !Object.hasOwn(ROLE_PERMISSIONS, role ?? '') || PROJECT_SCOPED_ROLES.includes(role)) {
  console.error('Usage: npm run admin:grant -- <email> <super_admin|payment_admin|finance_admin>');
  process.exit(1);
}
await connectDatabase(config.mongoUri);
try {
  const user = await grantRole(email, role);
  console.log(`${user.email} now has: ${user.roles.map((grant) => grant.role).join(', ')}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
