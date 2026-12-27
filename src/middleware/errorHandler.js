import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `No route matches ${req.method} ${req.originalUrl}`,
      details: null,
      request_id: req.id || null,
    },
  });
}

export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  // Handle invalid JSON bodies from express.json()
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON in request body',
        details: null,
        request_id: req.id || null,
      },
    });
  }

  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
        request_id: req.id || null,
      },
    });
  }

  // Map common PostgreSQL constraint error codes cleanly
  if (err && err.code === '23505') {
    return res.status(409).json({
      error: {
        code: 'DUPLICATE_CONFLICT',
        message: 'Operation conflicted with an existing record',
        details: err.constraint || null,
        request_id: req.id || null,
      },
    });
  }

  if (err && err.code === '23514') {
    return res.status(409).json({
      error: {
        code: 'CONSTRAINT_VIOLATION',
        message: 'Operation violates a database invariant',
        details: err.constraint || null,
        request_id: req.id || null,
      },
    });
  }

  logger.error('Unhandled request error', {
    request_id: req.id,
    path: req.originalUrl,
    error: err?.message || String(err),
    stack: err?.stack,
  });

  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      details: null,
      request_id: req.id || null,
    },
  });
}
