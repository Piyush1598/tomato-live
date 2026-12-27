import { env } from './config/env.js';
import { initDb, closeDb } from './db/index.js';
import { initRedis, closeRedis } from './cache/redis.js';
import { createApp } from './app.js';
import { startDispatchWorker, stopDispatchWorker } from './workers/dispatchWorker.js';
import { logger } from './utils/logger.js';

async function bootstrap() {
  const { mode: dbMode } = await initDb();
  const { enabled: redisEnabled } = await initRedis();

  const app = createApp();
  const server = app.listen(env.port, '0.0.0.0', () => {
    logger.info('Tomato Live server listening', {
      port: env.port,
      node_env: env.nodeEnv,
      db: dbMode,
      redis: redisEnabled ? 'enabled' : 'fallback',
      docs: `http://localhost:${env.port}/docs`,
      eval_hooks: env.enableEvalHooks,
    });
  });

  startDispatchWorker();

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}; shutting down gracefully`);
    stopDispatchWorker();
    server.close(async () => {
      await closeRedis();
      await closeDb();
      logger.info('Shutdown complete');
      process.exit(0);
    });
    // Force exit after 10s if sockets stay open
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  logger.error('Failed to start server', { error: err?.message, stack: err?.stack });
  process.exit(1);
});
