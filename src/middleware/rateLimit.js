import { env } from '../config/env.js';
import { getRedis } from '../cache/redis.js';
import { Errors } from '../utils/errors.js';

// In-memory sliding window store used when Redis is not configured
const memoryBuckets = new Map();

// Periodic cleanup to prevent unbounded memory growth
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryBuckets.entries()) {
    if (entry.resetAt <= now) {
      memoryBuckets.delete(key);
    }
  }
}, 60_000);
cleanupTimer.unref?.();

/**
 * Fixed/sliding window rate limiter backed by Redis (atomic INCR + PEXPIRE)
 * with graceful in-memory fallback.
 */
export function rateLimit({ name = 'global', windowMs = 60_000, max = 600, keyGenerator } = {}) {
  return async (req, res, next) => {
    if (!env.enableRateLimit) return next();

    const identifier = keyGenerator
      ? keyGenerator(req)
      : req.user?.id || req.ip || 'anonymous';
    const windowId = Math.floor(Date.now() / windowMs);
    const resetAtMs = (windowId + 1) * windowMs;
    const key = `rl:${name}:${identifier}:${windowId}`;

    try {
      let count = 1;
      const redis = getRedis();

      if (redis) {
        count = await redis.incr(key);
        if (count === 1) {
          await redis.pexpire(key, windowMs);
        }
      } else {
        let bucket = memoryBuckets.get(key);
        if (!bucket) {
          bucket = { count: 0, resetAt: resetAtMs };
          memoryBuckets.set(key, bucket);
        }
        bucket.count += 1;
        count = bucket.count;
      }

      const remaining = Math.max(0, max - count);
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAtMs / 1000)));

      if (count > max) {
        const retryAfter = Math.max(1, Math.ceil((resetAtMs - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        return next(
          Errors.tooManyRequests(
            `Rate limit exceeded for ${name} (${max} requests per ${Math.round(windowMs / 1000)}s)`,
            { retry_after_seconds: retryAfter }
          )
        );
      }

      return next();
    } catch {
      // Fail open so transient cache issues never take down dispatch
      return next();
    }
  };
}
