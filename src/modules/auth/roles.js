// Roles from docs/ADMIN_DASHBOARD.md. Customers and API services never sign in here:
// a customer holds a checkout token and a service holds a project credential.
export const ROLE_PERMISSIONS = Object.freeze({
  super_admin: ['projects.manage', 'methods.manage', 'users.manage', 'payments.read', 'proofs.read', 'capacity.read', 'audit.read', 'webhooks.manage', 'emails.manage', 'reports.read', 'health.read', 'health.manage'],
  payment_admin: ['payments.read', 'proofs.read', 'payments.decide', 'capacity.read', 'webhooks.manage', 'emails.manage', 'reports.read', 'health.read'],
  finance_admin: ['payments.read', 'proofs.read', 'capacity.read', 'reconciliation.manage', 'refunds.manage', 'audit.read', 'reports.read', 'health.read'],
  project_admin: ['payments.read', 'reports.read'],
  support: ['payments.read_masked'],
});

export const ROLE_LABELS = Object.freeze({
  super_admin: 'Super Admin',
  payment_admin: 'Payment Admin',
  finance_admin: 'Finance Admin',
  project_admin: 'Project Admin',
  support: 'Support',
});

export const PROJECT_SCOPED_ROLES = Object.freeze(['project_admin', 'support']);

const grantsWith = (user, permission) =>
  (user?.roles ?? []).filter((grant) => ROLE_PERMISSIONS[grant.role]?.includes(permission));

/** `can` answers "anywhere"; combine it with `projectFilter` when reading tenant data. */
export const can = (user, permission) => grantsWith(user, permission).length > 0;

/**
 * Query filter that limits tenant records to the projects a user may see.
 * A scoped role without a project matches nothing rather than everything.
 */
export function projectFilter(user, permissions) {
  const grants = [permissions].flat().flatMap((permission) => grantsWith(user, permission));
  if (grants.some((grant) => !PROJECT_SCOPED_ROLES.includes(grant.role))) {
    return {};
  }
  return { projectId: { $in: grants.map((grant) => grant.projectId).filter(Boolean) } };
}
