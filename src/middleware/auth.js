import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { Errors } from '../utils/errors.js';

/**
 * Verify JWT from Authorization: Bearer <token> header.
 * For SSE endpoints (EventSource cannot send headers), also allows ?token=<token>.
 */
export function authenticate(req, res, next) {
  const allowQueryToken = req.path.endsWith('/track');
  let token = null;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim()) {
    token = req.query.token.trim();
  }

  if (!token) {
    return next(Errors.unauthorized('Missing Bearer token'));
  }

  try {
    const payload = jwt.verify(token, env.jwtSecret);
    req.user = {
      id: payload.sub,
      role: payload.role,
      email: payload.email,
      name: payload.name,
    };
    return next();
  } catch (err) {
    const message = err.name === 'TokenExpiredError' ? 'Token has expired' : 'Invalid authentication token';
    return next(Errors.unauthorized(message));
  }
}

export function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next();
  }
  return authenticate(req, res, next);
}

/**
 * Restrict endpoint to specific roles.
 */
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return next(Errors.unauthorized());
    }
    if (!roles.includes(req.user.role)) {
      return next(
        Errors.forbidden(`Role '${req.user.role}' cannot access this endpoint (requires: ${roles.join(', ')})`)
      );
    }
    return next();
  };
}

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
    },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn }
  );
}
