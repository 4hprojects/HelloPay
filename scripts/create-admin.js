// Usage: npm run admin:create -- <email> "<name>" <role> [project-slug]
import { randomToken } from '../src/lib/crypto.js';
import { config } from '../src/config/index.js';
import { connectDatabase, disconnectDatabase } from '../src/lib/database.js';
import { isDuplicateKey } from '../src/lib/errors.js';
import { createUser } from '../src/modules/auth/auth.service.js';
import { PROJECT_SCOPED_ROLES, ROLE_PERMISSIONS } from '../src/modules/auth/roles.js';

const [email, name, role, slug] = process.argv.slice(2);
if (!email?.includes('@') || !name || !ROLE_PERMISSIONS[role] || PROJECT_SCOPED_ROLES.includes(role) !== Boolean(slug)) {
  console.error('Usage: npm run admin:create -- <email> "<name>" <role> [project-slug]');
  console.error(`Roles: ${Object.keys(ROLE_PERMISSIONS).join(', ')}`);
  console.error(`These need a project slug: ${PROJECT_SCOPED_ROLES.join(', ')}`);
  process.exit(1);
}

await connectDatabase(config.mongoUri);
try {
  let projectId = null;
  if (slug) {
    const { Project } = await import('../src/modules/projects/project.model.js');
    const project = await Project.findOne({ environment: config.environment, slug });
    if (!project) {
      throw new Error(`No project named ${slug}`);
    }
    projectId = project._id;
  }
  const password = randomToken(18);
  await createUser({ email, name, password, roles: [{ role, projectId }] });
  console.log(`Created ${role} ${email}\nPassword (shown once): ${password}`);
  console.log(`Sign in at ${config.baseUrl}/admin/login and set up an authenticator app.`);
} catch (error) {
  console.error(isDuplicateKey(error) ? 'That email already has an account.' : error.message);
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
