import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { config } from '../../config/index.js';
import { randomToken, safeEqual, sha256 } from '../../lib/crypto.js';
import { withTransaction } from '../../lib/database.js';
import { AppError, isDuplicateKey, notFound } from '../../lib/errors.js';
import { writeAudit } from '../audit/audit.js';
import { API_SCOPES, ApiCredential, Project } from './project.model.js';

const KEY_DAYS = 90;
const KEY_PATTERN = /^hp_test_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** Accept bare origins only: https, or http on this machine during development. */
export function parseOrigins(text) {
  const entries = String(text ?? '').split(/[\s,]+/).filter(Boolean);
  const origins = entries.map((entry) => {
    let url = null;
    try {
      url = new URL(entry);
    } catch {
      // Reported below.
    }
    const secure =
      url?.protocol === 'https:' ||
      (url?.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname) && config.environment !== 'staging');
    if (!secure || ![url.origin, `${url.origin}/`].includes(entry)) {
      throw new AppError(422, 'INVALID_ORIGIN', `Use an address like https://example.com, not "${entry.slice(0, 80)}".`);
    }
    return url.origin;
  });
  if (origins.length === 0 || origins.length > 10) {
    throw new AppError(422, 'INVALID_ORIGIN', 'Enter 1 to 10 return addresses.');
  }
  return [...new Set(origins)];
}

function parseSupportEmail(value) {
  const email = String(value ?? '').trim();
  if (email && !/^[^\s@<>"?&]+@[^\s@<>"?&]+\.[^\s@<>"?&]+$/.test(email)) {
    throw new AppError(422, 'INVALID_EMAIL', 'Enter a valid support email, or leave it empty.');
  }
  return email || null;
}

export const requireReason = (reason) => {
  const text = String(reason ?? '').trim();
  if (text.length < 5 || text.length > 500) {
    throw new AppError(422, 'REASON_REQUIRED', 'Give a reason of 5 to 500 characters.');
  }
  return text;
};

const snapshot = (project) => ({
  name: project.name,
  supportEmail: project.supportEmail ? 'set' : null,
  allowedReturnOrigins: [...project.allowedReturnOrigins],
  enabled: project.enabled,
});

export async function createProject(input, actor) {
  const slug = String(input.slug ?? '').trim();
  const name = String(input.name ?? '').trim();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug) || !name || name.length > 80) {
    throw new AppError(422, 'INVALID_PROJECT', 'Enter a name, and a short ID of 3 to 40 lowercase letters, digits or hyphens.');
  }
  const values = {
    slug,
    name,
    supportEmail: parseSupportEmail(input.supportEmail),
    allowedReturnOrigins: parseOrigins(input.origins),
  };
  try {
    return await withTransaction(async (session) => {
      const [project] = await Project.create([values], { session });
      await writeAudit(
        { ...actor, action: 'project.create', entityType: 'project', entityId: String(project._id), projectId: project._id, after: snapshot(project) },
        session,
      );
      return project;
    });
  } catch (error) {
    if (isDuplicateKey(error, 'slug')) {
      throw new AppError(409, 'PROJECT_EXISTS', 'A project with that short ID already exists.');
    }
    throw error;
  }
}

export async function findProject(id) {
  const project = mongoose.isValidObjectId(id)
    ? await Project.findOne({ _id: id, environment: config.environment })
    : null;
  if (!project) {
    throw notFound('That project does not exist.');
  }
  return project;
}

export async function updateProject(id, input, actor) {
  const reason = requireReason(input.reason);
  return withTransaction(async (session) => {
    const project = await Project.findOne({ _id: id, environment: config.environment }).session(session);
    const before = snapshot(project);
    project.set({
      name: String(input.name ?? '').trim().slice(0, 80) || project.name,
      supportEmail: parseSupportEmail(input.supportEmail),
      allowedReturnOrigins: parseOrigins(input.origins),
      enabled: input.enabled === 'on',
    });
    await project.save({ session });
    await writeAudit(
      { ...actor, action: 'project.update', entityType: 'project', entityId: String(project._id), projectId: project._id, before, after: snapshot(project), reason },
      session,
    );
    return project;
  });
}

/** Create a project key. The full key is returned once; only its hash is stored. */
export async function issueCredential(project, { label, scopes }, actor) {
  const chosen = [scopes ?? []].flat().filter((scope) => API_SCOPES.includes(scope));
  const name = String(label ?? '').trim();
  if (chosen.length === 0 || !name || name.length > 60) {
    throw new AppError(422, 'INVALID_KEY', 'Name the key and choose at least one permission.');
  }
  const prefix = randomBytes(8).toString('hex');
  const secret = randomToken(32);
  const credential = await withTransaction(async (session) => {
    const [created] = await ApiCredential.create(
      [{ projectId: project._id, label: name, prefix, secretHash: sha256(secret), scopes: chosen, expiresAt: new Date(Date.now() + KEY_DAYS * 86_400_000) }],
      { session },
    );
    await writeAudit(
      { ...actor, action: 'credential.issue', entityType: 'api_credential', entityId: String(created._id), projectId: project._id, after: { label: name, prefix, scopes: chosen } },
      session,
    );
    return created;
  });
  return { credential, key: `hp_test_${prefix}_${secret}` };
}

export async function revokeCredential(project, credentialId, actor) {
  if (!mongoose.isValidObjectId(credentialId)) {
    throw notFound('That key does not exist.');
  }
  await withTransaction(async (session) => {
    const credential = await ApiCredential.findOneAndUpdate(
      { _id: credentialId, projectId: project._id, revokedAt: null },
      { $set: { revokedAt: new Date() } },
      { session },
    );
    if (!credential) {
      throw notFound('That key does not exist or is already revoked.');
    }
    await writeAudit(
      { ...actor, action: 'credential.revoke', entityType: 'api_credential', entityId: String(credential._id), projectId: project._id },
      session,
    );
  });
}

/** Resolve a project key, or null. Test keys work only outside live, which does not exist yet. */
export async function authenticateKey(key) {
  const match = KEY_PATTERN.exec(String(key ?? ''));
  if (!match) {
    return null;
  }
  const credential = await ApiCredential.findOne({ prefix: match[1], environment: config.environment });
  const valid =
    safeEqual(credential?.secretHash ?? sha256(''), sha256(match[2])) &&
    credential &&
    !credential.revokedAt &&
    credential.expiresAt > new Date();
  if (!valid) {
    return null;
  }
  const project = await Project.findById(credential.projectId);
  if (!project) {
    return null;
  }
  if (!credential.lastUsedAt || Date.now() - credential.lastUsedAt > 60_000) {
    await ApiCredential.updateOne({ _id: credential._id }, { $set: { lastUsedAt: new Date() } });
  }
  return { credential, project };
}
