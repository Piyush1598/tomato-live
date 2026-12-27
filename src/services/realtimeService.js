import { getRedis, getRedisSubscriber, isRedisReady } from '../cache/redis.js';
import { logger } from '../utils/logger.js';

const CHANNEL_PREFIX = 'tomato:order:';
const subscribers = new Map(); // orderId -> Set<res>
let redisSubscribed = false;

function ensureRedisSubscription() {
  if (redisSubscribed || !isRedisReady()) return;
  const sub = getRedisSubscriber();
  if (!sub) return;

  redisSubscribed = true;
  sub.psubscribe(`${CHANNEL_PREFIX}*`).catch((err) => {
    logger.warn('Failed to psubscribe Redis SSE channel', { error: err.message });
    redisSubscribed = false;
  });

  sub.on('pmessage', (_pattern, channel, message) => {
    const orderId = channel.slice(CHANNEL_PREFIX.length);
    try {
      const { event, data } = JSON.parse(message);
      deliverLocal(orderId, event, data);
    } catch (err) {
      logger.warn('Failed to parse Redis pubsub message', { error: err.message });
    }
  });
}

function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function deliverLocal(orderId, event, data) {
  const clients = subscribers.get(orderId);
  if (!clients || clients.size === 0) return;

  for (const res of clients) {
    try {
      writeSseEvent(res, event, data);
    } catch {
      clients.delete(res);
    }
  }
}

/**
 * Subscribe an Express HTTP response as an SSE listener for an order.
 * Sends an initial snapshot and periodic heartbeat comments so proxies keep the connection open.
 */
export function subscribeOrderTrack(req, res, orderId, initialSnapshot) {
  ensureRedisSubscription();

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Disable Nginx/Render proxy buffering
  res.flushHeaders?.();

  if (!subscribers.has(orderId)) {
    subscribers.set(orderId, new Set());
  }
  const clients = subscribers.get(orderId);
  clients.add(res);

  // Immediately deliver current order state + rider location + ETA
  writeSseEvent(res, 'snapshot', initialSnapshot);

  // Send periodic heartbeat comment every 15 seconds
  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(heartbeat);
      return;
    }
    res.write(': heartbeat\n\n');
  }, 15_000);
  heartbeat.unref?.();

  const cleanup = () => {
    clearInterval(heartbeat);
    clients.delete(res);
    if (clients.size === 0) {
      subscribers.delete(orderId);
    }
  };

  req.on('close', cleanup);
  res.on('error', cleanup);
}

/**
 * Broadcast an order event to all connected SSE subscribers.
 * Uses Redis Pub/Sub for multi-instance fanout when available; otherwise delivers locally.
 */
export function publishOrderEvent(orderId, event, data) {
  const enriched = {
    order_id: orderId,
    ts: new Date().toISOString(),
    ...data,
  };

  if (isRedisReady()) {
    const redis = getRedis();
    redis
      .publish(`${CHANNEL_PREFIX}${orderId}`, JSON.stringify({ event, data: enriched }))
      .catch((err) => {
        logger.warn('Redis publish failed; falling back to local SSE delivery', { error: err.message });
        deliverLocal(orderId, event, enriched);
      });
  } else {
    deliverLocal(orderId, event, enriched);
  }
}

export function getActiveSubscriberCount() {
  let total = 0;
  for (const set of subscribers.values()) {
    total += set.size;
  }
  return total;
}

export function resetRealtimeState() {
  for (const set of subscribers.values()) {
    for (const res of set) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }
  subscribers.clear();
  redisSubscribed = false;
}
