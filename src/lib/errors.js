/** An expected failure with a stable code and a message that is safe to show. */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (message = 'Not found.') => new AppError(404, 'NOT_FOUND', message);

/** True when a write violated the unique index that covers `field`. */
export const isDuplicateKey = (error, field) =>
  error?.code === 11000 && (!field || Object.hasOwn(error.keyPattern ?? {}, field));
