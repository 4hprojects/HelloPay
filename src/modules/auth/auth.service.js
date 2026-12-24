import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { config } from '../../config/index.js';
import { decrypt, encrypt, sha256 } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError } from '../../lib/errors.js';
import { writeAudit } from '../audit/audit.js';
import { base32Encode, generateTotpSecret, matchTotp } from './totp.js';
import { User } from './user.model.js';

const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const RECOVERY_CODES = 10;
const MFA_PURPOSE = 'user.mfa';

export const hashPassword = (password) => {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new AppError(422, 'WEAK_PASSWORD', 'Use a password of 12 to 128 characters.');
  }
  return argon2.hash(password, ARGON2_OPTIONS);
};

// Verified for unknown accounts so that response time does not reveal which emails exist.
const dummyHash = argon2.hash(randomBytes(16).toString('hex'), ARGON2_OPTIONS);

const isLocked = (user) => Boolean(user.lockedUntil && user.lockedUntil > new Date());

const audit = (user, action, outcome, context, session) =>
  writeAudit(
    {
      actorType: 'user',
      actorId: user ? String(user._id) : null,
      action,
      outcome,
      entityType: 'user',
      entityId: user ? String(user._id) : null,
      correlationId: context?.correlationId,
    },
    session,
  );

async function recordFailure(user, action, context) {
  // One atomic pipeline update, so parallel guesses cannot skip the lock.
  const failures = { $add: ['$failedAttempts', 1] };
  await User.updateOne(
    { _id: user._id },
    [
      {
        $set: {
          failedAttempts: { $cond: [{ $gte: [failures, MAX_FAILURES] }, 0, failures] },
          lockedUntil: {
            $cond: [
              { $gte: [failures, MAX_FAILURES] },
              new Date(Date.now() + LOCK_MINUTES * 60_000),
              '$lockedUntil',
            ],
          },
        },
      },
    ],
    { updatePipeline: true },
  );
  await audit(user, action, 'denied', context);
}

/** Return the user when the password is right, or null. Unknown, locked and disabled look the same. */
export async function checkPassword(email, password, context) {
  const user = await User.findOne({
    environment: config.environment,
    email: String(email ?? '').trim().toLowerCase(),
  });
  const candidate = String(password ?? '').slice(0, 129);
  const valid = await argon2.verify(user?.passwordHash ?? (await dummyHash), candidate);
  if (!user) {
    await audit(null, 'auth.password', 'denied', context);
    return null;
  }
  if (user.disabledAt || isLocked(user)) {
    await audit(user, 'auth.password', 'denied', context);
    return null;
  }
  if (!valid) {
    await recordFailure(user, 'auth.password', context);
    return null;
  }
  return user;
}

const normalizeCode = (code) => String(code ?? '').replace(/[\s-]/g, '').toUpperCase();

/** Verify an authenticator code or consume a recovery code. Each can be used once. */
export async function checkSecondFactor(userId, rawCode, context) {
  const user = await User.findById(userId);
  if (!user?.mfa.enabledAt || user.disabledAt || isLocked(user)) {
    return null;
  }
  const code = normalizeCode(rawCode);
  let accepted = false;
  let action = 'auth.mfa';

  if (/^\d{6}$/.test(code)) {
    const step = matchTotp(decrypt(user.mfa.secret, MFA_PURPOSE), code);
    if (step !== null) {
      const result = await User.updateOne(
        { _id: user._id, 'mfa.lastStep': { $lt: step } },
        { $set: { 'mfa.lastStep': step } },
      );
      accepted = result.modifiedCount === 1;
    }
  } else if (code.length === 16) {
    action = 'auth.recovery_code';
    const hash = sha256(code);
    const result = await User.updateOne(
      { _id: user._id, 'mfa.recoveryHashes': hash },
      { $pull: { 'mfa.recoveryHashes': hash } },
    );
    accepted = result.modifiedCount === 1;
  }

  if (!accepted) {
    await recordFailure(user, action, context);
    return null;
  }
  await User.updateOne({ _id: user._id }, { $set: { failedAttempts: 0, lockedUntil: null } });
  await audit(user, action, 'success', context);
  return user;
}

/** Start enrolment, or continue it with the same secret after a page reload. */
export async function beginMfaEnrolment(userId) {
  const user = await User.findById(userId);
  if (!user || user.mfa.enabledAt) {
    throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-step sign-in is already set up.');
  }
  if (!user.mfa.secret) {
    user.mfa.secret = encrypt(generateTotpSecret(), MFA_PURPOSE);
    await user.save();
  }
  return { user, secret: decrypt(user.mfa.secret, MFA_PURPOSE) };
}

/** Finish enrolment. Returns recovery codes once, or null when the code is wrong. */
export async function confirmMfaEnrolment(userId, rawCode, context) {
  const user = await User.findById(userId);
  if (!user?.mfa.secret || user.mfa.enabledAt || user.disabledAt || isLocked(user)) {
    return null;
  }
  const step = matchTotp(decrypt(user.mfa.secret, MFA_PURPOSE), normalizeCode(rawCode));
  if (step === null) {
    await recordFailure(user, 'auth.mfa_enrol', context);
    return null;
  }
  const codes = Array.from({ length: RECOVERY_CODES }, () => base32Encode(randomBytes(10)));
  await withTransaction(async (session) => {
    const result = await User.updateOne(
      { _id: user._id, 'mfa.enabledAt': null },
      {
        $set: {
          'mfa.enabledAt': new Date(),
          'mfa.lastStep': step,
          'mfa.recoveryHashes': codes.map(sha256),
          failedAttempts: 0,
          lockedUntil: null,
        },
      },
      { session },
    );
    if (result.modifiedCount !== 1) {
      throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-step sign-in is already set up.');
    }
    await audit(user, 'auth.mfa_enrol', 'success', context, session);
  });
  return codes.map((code) => code.match(/.{4}/g).join('-'));
}

export async function createUser({ email, name, password, roles }, actorId = null) {
  const passwordHash = await hashPassword(password);
  return withTransaction(async (session) => {
    const [user] = await User.create([{ email, name, passwordHash, roles }], { session });
    await writeAudit(
      {
        actorType: actorId ? 'user' : 'system',
        actorId,
        action: 'user.create',
        entityType: 'user',
        entityId: String(user._id),
        after: { roles: roles.map(({ role, projectId }) => ({ role, projectId: projectId ?? null })) },
      },
      session,
    );
    return user;
  });
}

/** Give an existing account one more global role. */
export function grantRole(email, role) {
  return withTransaction(async (session) => {
    const user = await User.findOne({ environment: config.environment, email: String(email).toLowerCase() }).session(session);
    if (!user) {
      throw new AppError(404, 'NOT_FOUND', 'No account uses that email.');
    }
    if (user.roles.some((grant) => grant.role === role)) {
      return user;
    }
    user.roles.push({ role });
    await user.save({ session });
    await writeAudit(
      { actorType: 'system', action: 'user.grant_role', entityType: 'user', entityId: String(user._id), after: { role } },
      session,
    );
    return user;
  });
}

/**
 * A code typed into a form confirms the person again for that one action.
 * No code is not an error here: the service knows when one is needed.
 */
export async function confirmCode(req) {
  if (!String(req.body.code ?? '').trim()) {
    return false;
  }
  if (!(await checkSecondFactor(req.user._id, req.body.code, req))) {
    throw new AppError(422, 'CODE_WRONG', 'That code did not work. Each code works once, so wait for the next one.');
  }
  return true;
}
