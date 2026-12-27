import crypto from 'crypto';
import { logger } from '../utils/logger.js';

export function requestIdMiddleware(req, res, next) {
  const incoming = req.headers['x-request-id'];
  req.id = typeof incoming === 'string' && incoming.trim() ? incoming.trim() : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);

  const startedAt = Date.now();
  res.on('finish', () => {
    // Keep logs quiet for health checks and noisy 5s location pings unless slow/error
    const isNoisy =
      req.path === '/health' ||
      (req.path.endsWith('/location') && res.statusCode < 400 && Date.now() - startedAt < 250);
    if (!isNoisy) {
      logger.info('http_request', {
        request_id: req.id,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        duration_ms: Date.now() - startedAt,
      });
    }
  });

  next();
}
