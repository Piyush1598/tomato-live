import Redis from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

let client = null;
let subscriber = null;
let ready = false;

function createRedisClient(role) {
  const instance = new Redis(env.redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: true,
    tls: env.redisUrl.startsWith('rediss://') ? {} : undefined,
    retryStrategy: (times) => {
      if (times > 5) return null; // Stop retrying and stay on graceful fallback
      return Math.min(times * 250, 2000);
    },
  });

  instance.on('error', (err) => {
    logger.warn(`Redis ${role} error`, { error: err.message });
    if (role === 'client') ready = false;
  });

  instance.on('ready', () => {
    if (role === 'client') {
      ready = true;
      logger.info('Redis client connected');
    }
  });

  return instance;
}

export async function initRedis() {
  if (!env.redisUrl) {
    logger.info('REDIS_URL not set — using PostgreSQL spatial queries & in-process Pub/Sub fallback');
    return { enabled: false };
  }

  try {
    client = createRedisClient('client');
    subscriber = createRedisClient('subscriber');
    await Promise.all([client.connect(), subscriber.connect()]);
    await client.ping();
    ready = true;
    logger.info('Connected to Redis (GEO index + Pub/Sub + Rate Limiting enabled)');
    return { enabled: true };
  } catch (err) {
    logger.warn('Failed to connect to Redis; continuing with PostgreSQL fallback', {
      error: err.message,
    });
    await closeRedis();
    return { enabled: false };
  }
}

export function isRedisReady() {
  return ready && client !== null;
}

export function getRedis() {
  return isRedisReady() ? client : null;
}

export function getRedisSubscriber() {
  return isRedisReady() ? subscriber : null;
}

export async function closeRedis() {
  ready = false;
  const tasks = [];
  if (client) {
    tasks.push(client.quit().catch(() => client.disconnect()));
    client = null;
  }
  if (subscriber) {
    tasks.push(subscriber.quit().catch(() => subscriber.disconnect()));
    subscriber = null;
  }
  await Promise.all(tasks);
}
