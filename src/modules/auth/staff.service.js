// Staff accounts: who may sign in, with which roles. Every change needs a reason and a new code, and is audited.
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { randomToken } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey, notFound } from '../../lib/errors.js';
import { writeAudit } from '../audit/audit.js';
import { Project } from '../projects/project.model.js';
import { requireReason } from '../projects/project.service.js';
import { createUser, demandCode, hashPassword } from './auth.service.js';
import { PROJECT_SCOPED_ROLES, ROLE_PERMISSIONS } from './roles.js';
import { User } from './user.model.js';

const refuse = (status, code, message) => new AppError(status, code, message);
const scope = { environment: config.environment };
const temporaryPassword = () => randomToken(18);
const NO_MFA = { secret: null, enabledAt: null, lastStep: 0, recoveryHashes: [] };

export async function findStaff(id) {
  const person = mongoose.isValidObjectId(id) ? await User.findOne({ ...scope, _id: id }) : null;
  if (!person) {
    throw notFound('That account does not exist.');
  }
  return person;
}

/** Check a role choice from a form. Project roles need a project, the others must not have one. */
async function parseGrant({ role, projectId }) {
  if (typeof role !== 'string' || !Object.hasOwn(ROLE_PERMISSIONS, role)) {
    throw refuse(422, 'ROLE_REQUIRED', 'Choose a role.');
  }
  if (!PROJECT_SCOPED_ROLES.includes(role)) {
    return { role, projectId: null };
  }
  const project = mongoose.isValidObjectId(projectId) && projectId ? await Project.findOne({ ...scope, _id: projectId }) : null;
  if (!project) {
    throw refuse(422, 'PROJECT_REQUIRED', 'Project Admin and Support work for one project. Choose it.');
  }
  return { role, projectId: project._id };
}

const sameGrant = (one, other) => one.role === other.role && String(one.projectId ?? '') === String(other.projectId ?? '');

/** Refuse a change that would leave nobody who can sign in and manage accounts. */
async function keepOneSuperAdmin(person, session) {
  const admins = { ...scope, 'roles.role': 'super_admin' };
  // Writing every Super Admin makes two such changes at the same moment conflict, and the later one checks again.
  await User.updateMany(admins, { $set: { updatedAt: new Date() } }, { session });
  if (!(await User.exists({ ...admins, _id: { $ne: person._id }, disabledAt: null, 'mfa.enabledAt': { $ne: null } }).session(session))) {
    throw refuse(409, 'LAST_SUPER_ADMIN', 'This is the last Super Admin who can sign in. Give another person that role first, and let them sign in once.');
  }
}

/** One audited change to one account. `change` may refuse, and returns the update and what to audit. */
async function changeStaff(id, { reason, confirm, action }, actor, change) {
  const note = requireReason(reason);
  await findStaff(id);
  await demandCode(confirm);
  return withTransaction(async (session) => {
    const person = await User.findOne({ ...scope, _id: id }).session(session);
    const { update, before, after } = await change(person, session);
    // No update validators: the role rule reads the whole entry, which they do not provide. parseGrant applies it.
    const updated = await User.findOneAndUpdate({ _id: person._id }, update, { session, returnDocument: 'after' });
    await writeAudit({ ...actor, action, entityType: 'user', entityId: String(person._id), before, after, reason: note }, session);
    return updated;
  });
}

const refuseSelf = (person, actor, message) => {
  if (String(person._id) === actor.actorId) {
    throw refuse(409, 'OWN_ACCOUNT', message);
  }
};

/** Create an account. Returns the first password once; the person must replace it after signing in. */
export async function addStaff({ email, name, role, projectId, reason, confirm }, actor) {
  const address = String(email ?? '').trim().toLowerCase();
  const fullName = String(name ?? '').trim();
  if (address.length > 254 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(address)) {
    throw refuse(422, 'INVALID_EMAIL', 'Enter a valid email address.');
  }
  if (!fullName || fullName.length > 120) {
    throw refuse(422, 'NAME_REQUIRED', 'Enter a name of up to 120 characters.');
  }
  const grant = await parseGrant({ role, projectId });
  const note = requireReason(reason);
  if (await User.exists({ ...scope, email: address })) {
    throw refuse(409, 'EMAIL_USED', 'That email already has an account.');
  }
  await demandCode(confirm);
  const password = temporaryPassword();
  try {
    const person = await createUser({ email: address, name: fullName, password, roles: [grant], mustChangePassword: true }, actor.actorId, note);
    return { person, password };
  } catch (error) {
    if (isDuplicateKey(error, 'email')) {
      throw refuse(409, 'EMAIL_USED', 'That email already has an account.');
    }
    throw error;
  }
}

export async function addRole(id, { role, projectId, ...input }, actor) {
  const grant = await parseGrant({ role, projectId });
  return changeStaff(id, { ...input, action: 'user.grant_role' }, actor, (person) => {
    if (person.roles.some((item) => sameGrant(item, grant))) {
      throw refuse(409, 'ROLE_EXISTS', 'This person already has that role.');
    }
    return { update: { $push: { roles: grant } }, after: grant };
  });
}

export async function removeRole(id, { role, projectId, ...input }, actor) {
  return changeStaff(id, { ...input, action: 'user.remove_role' }, actor, async (person, session) => {
    const grant = person.roles.find((item) => sameGrant(item, { role, projectId }));
    if (!grant) {
      throw refuse(409, 'ROLE_MISSING', 'This person no longer has that role. Refresh the page.');
    }
    if (grant.role === 'super_admin') {
      await keepOneSuperAdmin(person, session);
    }
    return { update: { $pull: { roles: { role: grant.role, projectId: grant.projectId } } }, before: { role: grant.role, projectId: grant.projectId } };
  });
}

/** Turn an account off. Open sessions end at once, because every request checks the account. */
export const disableStaff = (id, input, actor) =>
  changeStaff(id, { ...input, action: 'user.disable' }, actor, async (person, session) => {
    refuseSelf(person, actor, 'You cannot turn off your own account. Ask another Super Admin.');
    if (person.disabledAt) {
      throw refuse(409, 'ALREADY_DISABLED', 'This account is already off.');
    }
    if (person.roles.some((item) => item.role === 'super_admin')) {
      await keepOneSuperAdmin(person, session);
    }
    return { update: { $set: { disabledAt: new Date() }, $inc: { sessionVersion: 1 } }, before: { disabled: false }, after: { disabled: true } };
  });

export const enableStaff = (id, input, actor) =>
  changeStaff(id, { ...input, action: 'user.enable' }, actor, (person) => {
    if (!person.disabledAt) {
      throw refuse(409, 'ALREADY_ENABLED', 'This account is already on.');
    }
    return { update: { $set: { disabledAt: null, failedAttempts: 0, lockedUntil: null } }, before: { disabled: true }, after: { disabled: false } };
  });

export const signOutEverywhere = (id, input, actor) =>
  changeStaff(id, { ...input, action: 'user.sign_out_everywhere' }, actor, () => ({ update: { $inc: { sessionVersion: 1 } } }));

/**
 * For a lost password or authenticator: a new first password, no authenticator, and signed out everywhere.
 * Both change together, because the old password alone could otherwise set up someone else's authenticator.
 */
const resetUpdate = (passwordHash) => ({
  $set: { passwordHash, mustChangePassword: true, mfa: NO_MFA, failedAttempts: 0, lockedUntil: null },
  $inc: { sessionVersion: 1 },
});

export async function resetSignIn(id, input, actor) {
  const password = temporaryPassword();
  const passwordHash = await hashPassword(password);
  const person = await changeStaff(id, { ...input, action: 'user.reset_sign_in' }, actor, async (found, session) => {
    refuseSelf(found, actor, 'Replace your own password and authenticator on the My account page.');
    if (found.roles.some((item) => item.role === 'super_admin') && !found.disabledAt) {
      await keepOneSuperAdmin(found, session);
    }
    return { update: resetUpdate(passwordHash) };
  });
  return { person, password };
}

/** The same from the server's own command line, for the only Super Admin who is locked out. */
export async function resetSignInLocally(email) {
  const person = await User.findOne({ ...scope, email: String(email ?? '').trim().toLowerCase() });
  if (!person) {
    throw notFound('No account uses that email.');
  }
  if (person.disabledAt) {
    throw refuse(409, 'ALREADY_DISABLED', 'That account is off. A Super Admin can turn it on.');
  }
  const password = temporaryPassword();
  const passwordHash = await hashPassword(password);
  await withTransaction(async (session) => {
    await User.updateOne({ _id: person._id }, resetUpdate(passwordHash), { session });
    await writeAudit({ actorType: 'system', actorId: null, action: 'user.reset_sign_in', entityType: 'user', entityId: String(person._id), reason: 'From the command line on the server' }, session);
  });
  return { person, password };
}
