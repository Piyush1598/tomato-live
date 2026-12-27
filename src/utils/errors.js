/**
 * Single consistent error type across the entire API.
 * Every HTTP error response has the exact shape:
 *   { error: { code, message, details, request_id } }
 */
export class AppError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  unauthorized: (message = 'Authentication required') =>
    new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'You do not have permission to perform this action') =>
    new AppError(403, 'FORBIDDEN', message),
  notFound: (message = 'Resource not found') =>
    new AppError(404, 'NOT_FOUND', message),
  validation: (message = 'Invalid request payload', details = null) =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
  conflict: (code, message, details = null) =>
    new AppError(409, code, message, details),
  gone: (code, message, details = null) =>
    new AppError(410, code, message, details),
  tooManyRequests: (message = 'Too many requests, please slow down', details = null) =>
    new AppError(429, 'RATE_LIMITED', message, details),
  internal: (message = 'Internal server error') =>
    new AppError(500, 'INTERNAL_ERROR', message),
};
