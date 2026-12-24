// Adapted from HelloDeploy packages/observability/src/logger.js and packages/security/src/redact.js.
const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'token',
  'secret',
  'code',
  'recoverycodes',
  'authorization',
  'cookie',
  '_csrf',
  'email',
  'reference',
  'checkouturl',
  'apikey',
  'secrethash',
]);

export function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  if (depth > 8) {
    return '[TRUNCATED]';
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : redact(item, depth + 1),
    ]),
  );
}

function write(level, message, meta) {
  if (process.env.LOG_LEVEL === 'silent') {
    return;
  }
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    msg: message,
    ...(meta ? { meta: redact(meta) } : {}),
  });
  (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
}

export const logger = {
  info: (message, meta) => write('info', message, meta),
  warn: (message, meta) => write('warn', message, meta),
  error: (message, meta) => write('error', message, meta),
};
