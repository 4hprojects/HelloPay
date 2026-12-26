import path from 'node:path';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ENVIRONMENTS = ['development', 'test', 'staging'];

/** True when every server in a MongoDB address is this computer. An address that is not understood is not local. */
function isLocalMongo(uri) {
  const [, authority] = /^mongodb:\/\/([^/?]+)/.exec(uri) ?? [];
  if (!authority) {
    return false; // mongodb+srv always names other machines
  }
  const hosts = authority.slice(authority.lastIndexOf('@') + 1).split(',');
  return hosts.every((host) => LOCAL_HOSTS.has(host.replace(/:\d+$/, '')));
}

/**
 * Validate environment variables and return an immutable config.
 * Throws one error that lists every problem, naming variables but never values.
 */
export function loadConfig(source) {
  const problems = [];
  const read = (name) => String(source[name] ?? '').trim();

  const required = (name) => {
    const value = read(name);
    if (!value) {
      problems.push(`${name} is required`);
    }
    return value;
  };

  const integer = (name, fallback, min, max) => {
    const raw = read(name);
    const value = raw === '' ? fallback : Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
    }
    return value;
  };

  // Live collections need a separate owner release approval (HP-13).
  // Until then there is no code path that enables them, so refuse to start.
  if (!['', 'false'].includes(read('PAYMENT_LIVE_ENABLED').toLowerCase())) {
    problems.push('PAYMENT_LIVE_ENABLED must be false: live payments are not released');
  }

  // Real email needs its own owner approval. Only the pretend sender exists, and RESEND_API_KEY is never read.
  if (!['', 'mock'].includes(read('EMAIL_PROVIDER'))) {
    problems.push('EMAIL_PROVIDER must be mock: real email is not released');
  }

  const environment = read('APP_ENVIRONMENT') || 'development';
  if (!ENVIRONMENTS.includes(environment)) {
    problems.push(`APP_ENVIRONMENT must be one of: ${ENVIRONMENTS.join(', ')}`);
  }

  const sessionSecret = required('SESSION_SECRET');
  if (sessionSecret && sessionSecret.length < 32) {
    problems.push('SESSION_SECRET must be at least 32 characters');
  }

  const encryptionKey = Buffer.from(required('ENCRYPTION_KEY'), 'base64');
  if (encryptionKey.length > 0 && encryptionKey.length !== 32) {
    problems.push('ENCRYPTION_KEY must be 32 bytes encoded as base64');
  }

  // Replacing the key: the new key goes in ENCRYPTION_KEY, and earlier ones only open what they closed.
  const keyOf = (name, text) => {
    const key = Buffer.from(text, 'base64');
    if (key.length !== 32) {
      problems.push(`${name} must be 32 bytes encoded as base64`);
    }
    return key;
  };
  const oldKeys = read('ENCRYPTION_KEYS_OLD').split(',').map((text) => text.trim()).filter(Boolean).map((text) => keyOf('Each key in ENCRYPTION_KEYS_OLD', text));
  // Hashes find equal references. With another key, old and new hashes would silently never match again.
  if (oldKeys.length > 0 && !read('HASH_KEY')) {
    problems.push('HASH_KEY is required with ENCRYPTION_KEYS_OLD: set it to the first ENCRYPTION_KEY that this system used');
  }
  const hashKey = read('HASH_KEY') ? keyOf('HASH_KEY', read('HASH_KEY')) : encryptionKey;

  const mongoUri = required('MONGODB_URI');
  // Seed scripts and unfinished code run in development, so they must not reach a shared database by accident.
  if (environment === 'development' && mongoUri && !isLocalMongo(mongoUri) && read('ALLOW_REMOTE_DATABASE') !== 'true') {
    problems.push('MONGODB_URI names a database on another machine. Use the local one, or set ALLOW_REMOTE_DATABASE=true. If .env sets a name twice, the last line counts');
  }
  const redisUrl = read('REDIS_URL');
  if (environment === 'staging' && !redisUrl) {
    problems.push('REDIS_URL is required in staging');
  }

  let baseUrl = null;
  try {
    baseUrl = new URL(required('APP_BASE_URL'));
    if (baseUrl.protocol !== 'https:' && !LOCAL_HOSTS.has(baseUrl.hostname)) {
      problems.push('APP_BASE_URL must use https unless it is a local address');
    }
  } catch {
    problems.push('APP_BASE_URL must be a valid URL');
  }

  const config = {
    environment,
    offsiteBackups: read('OFFSITE_BACKUPS') === 'true',
    host: read('HOST') || '127.0.0.1',
    port: integer('PORT', 4100, 1, 65535),
    baseUrl: baseUrl?.origin,
    secureCookies: baseUrl?.protocol === 'https:',
    trustProxy: integer('TRUST_PROXY_HOPS', 0, 0, 5),
    mongoUri,
    redisUrl,
    sessionSecret,
    encryptionKeys: Object.freeze([encryptionKey, ...oldKeys]), // the first one encrypts
    hashKey,
    evidenceDir: path.resolve(read('EVIDENCE_DIR') || 'var/evidence'),
    // Provisional defaults, see docs/IMPLEMENTATION_PLAN.md.
    sessionMinutes: integer('CHECKOUT_SESSION_MINUTES', 1440, 5, 43200),
    reservationMinutes: integer('RESERVATION_MINUTES', 30, 5, 1440),
    maxProofBytes: integer('MAX_PROOF_BYTES', 10 * 1024 * 1024, 1024, 25 * 1024 * 1024),
    maxProofPixels: integer('MAX_PROOF_PIXELS', 40_000_000, 10_000, 100_000_000),
    // Account-wide totals at which HelloPay stops sending. Lower them to leave room for other projects.
    emailDailyCap: integer('RESEND_DAILY_CAP', 100, 0, 100),
    emailMonthlyCap: integer('RESEND_MONTHLY_CAP', 3000, 0, 3000),
    maxProofAttempts: integer('MAX_PROOF_ATTEMPTS', 5, 1, 20),
  };

  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }
  return Object.freeze(config);
}

export const config = loadConfig(process.env);
