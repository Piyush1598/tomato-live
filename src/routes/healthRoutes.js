import { Router } from 'express';
import { getDbMode, query } from '../db/index.js';
import { isRedisReady } from '../cache/redis.js';
import { env } from '../config/env.js';

const router = Router();

router.get('/', async (_req, res) => {
  try {
    await query('SELECT 1');
    res.status(200).json({
      status: 'ok',
      service: 'tomato-live',
      database: getDbMode(),
      redis: isRedisReady() ? 'connected' : 'fallback',
      features: {
        eval_hooks: env.enableEvalHooks,
        batching: env.enableBatching,
        surge_aware: env.enableSurge,
        rate_limiting: env.enableRateLimit,
        llm_support: env.llmApiKey ? env.llmProvider : 'deterministic_tools',
      },
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(503).json({
      status: 'degraded',
      error: err.message,
    });
  }
});

export default router;
