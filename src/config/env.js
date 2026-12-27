import dotenv from 'dotenv';

dotenv.config();

function toBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toInt(value, defaultValue) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function toFloat(value, defaultValue) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export const env = {
  port: toInt(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',

  // Database: PostgreSQL URL or empty string for embedded PGlite (local/test)
  databaseUrl: process.env.DATABASE_URL || '',
  databaseSsl: toBool(process.env.DATABASE_SSL, process.env.NODE_ENV === 'production'),
  pgliteDir: process.env.PGLITE_DIR || '',

  // Optional Redis (Upstash / Redis Cloud / local Redis)
  redisUrl: process.env.REDIS_URL || '',

  // Auth
  jwtSecret: process.env.JWT_SECRET || 'dev-only-jwt-secret-change-in-production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  // Payments webhook
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  webhookToleranceSeconds: toInt(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),

  // Automated evaluation test hooks
  enableEvalHooks: toBool(process.env.ENABLE_EVAL_HOOKS, true),

  // Dispatch & location tuning
  dispatchRadiusKm: toFloat(process.env.DISPATCH_RADIUS_KM, 5),
  dispatchMaxRadiusKm: toFloat(process.env.DISPATCH_MAX_RADIUS_KM, 15),
  offerTimeoutSeconds: toInt(process.env.OFFER_TIMEOUT_SECONDS, 30),
  riderOfflineSeconds: toInt(process.env.RIDER_OFFLINE_SECONDS, 60),
  dispatchPollMs: toInt(process.env.DISPATCH_POLL_MS, 150),
  dispatchWorkerConcurrency: toInt(process.env.DISPATCH_WORKER_CONCURRENCY, 4),
  locationDefaultSpeedKmh: toFloat(process.env.LOCATION_DEFAULT_SPEED_KMH, 25),
  locationDbFlushMs: toInt(process.env.LOCATION_DB_FLUSH_MS, 0),

  // Bonus feature toggles
  enableBatching: toBool(process.env.ENABLE_BATCHING, true),
  enableSurge: toBool(process.env.ENABLE_SURGE, true),
  enableRateLimit: toBool(process.env.ENABLE_RATE_LIMIT, true),

  // Optional LLM configuration for M7 AI Support
  llmProvider: (process.env.LLM_PROVIDER || 'gemini').toLowerCase(),
  llmApiKey: process.env.LLM_API_KEY || '',
  llmModel: process.env.LLM_MODEL || 'gemini-3.8-flash',
};
