import { env } from '../config/env.js';
import { query, withTransaction } from '../db/index.js';
import { logger } from '../utils/logger.js';
import { processDispatchOrderJob, expireOffer, sweepExpiredOffers } from '../services/dispatchService.js';
import { sweepOfflineRiders } from '../services/locationService.js';
import { registerDispatchWakeup } from '../services/orderService.js';

let running = false;
let loopTimer = null;
let sweepTimer = null;
let draining = false;
let wakeupRequested = false;

/**
 * Atomically claim up to `batchSize` ready jobs using `FOR UPDATE SKIP LOCKED`.
 * Safe even if multiple Node.js worker instances run concurrently!
 */
async function claimJobs(batchSize) {
  return withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE dispatch_jobs
       SET status = 'PROCESSING',
           attempts = attempts + 1,
           locked_at = NOW(),
           updated_at = NOW()
       WHERE id IN (
         SELECT id
         FROM dispatch_jobs
         WHERE status = 'PENDING'
           AND run_at <= NOW()
         ORDER BY run_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [batchSize]
    );
    return res.rows;
  });
}

async function handleJob(job) {
  try {
    if (job.job_type === 'DISPATCH_ORDER') {
      await processDispatchOrderJob(job.order_id, job.payload || {});
    } else if (job.job_type === 'EXPIRE_OFFER') {
      const offerId = job.offer_id || job.payload?.offer_id;
      if (offerId) {
        await expireOffer(offerId);
      }
    }

    await query(
      `UPDATE dispatch_jobs SET status = 'DONE', updated_at = NOW() WHERE id = $1`,
      [job.id]
    );
  } catch (err) {
    const shouldRetry = job.attempts < job.max_attempts;
    const retryDelayMs = Math.min(10_000, 500 * job.attempts);
    await query(
      `UPDATE dispatch_jobs
       SET status = $2,
           run_at = $3::timestamptz,
           last_error = $4,
           updated_at = NOW()
       WHERE id = $1`,
      [
        job.id,
        shouldRetry ? 'PENDING' : 'FAILED',
        new Date(Date.now() + retryDelayMs).toISOString(),
        err?.message || String(err),
      ]
    );
    logger.warn('Dispatch job failed', {
      job_id: job.id,
      job_type: job.job_type,
      order_id: job.order_id,
      retrying: shouldRetry,
      error: err?.message,
    });
  }
}

async function drainQueue() {
  if (!running || draining) return;
  draining = true;

  try {
    do {
      wakeupRequested = false;
      const jobs = await claimJobs(env.dispatchWorkerConcurrency);
      if (jobs.length === 0) break;

      await Promise.all(jobs.map((job) => handleJob(job)));

      // If batch was full, loop again immediately without waiting for poll timer
      if (jobs.length >= env.dispatchWorkerConcurrency) {
        wakeupRequested = true;
      }
    } while (running && wakeupRequested);
  } catch (err) {
    logger.error('Dispatch worker drain error', { error: err?.message });
  } finally {
    draining = false;
  }
}

let lastOfflineSweepMs = 0;

async function runSafetySweeps() {
  if (!running) return;
  try {
    await sweepExpiredOffers();
    const now = Date.now();
    if (now - lastOfflineSweepMs >= 10_000) {
      lastOfflineSweepMs = now;
      await sweepOfflineRiders();
    }
  } catch (err) {
    logger.warn('Safety sweep error', { error: err?.message });
  }
}

export function startDispatchWorker() {
  if (running) return;
  running = true;

  registerDispatchWakeup(() => {
    if (!running) return;
    wakeupRequested = true;
    setImmediate(() => {
      void drainQueue();
    });
  });

  loopTimer = setInterval(() => {
    void drainQueue();
  }, env.dispatchPollMs);
  loopTimer.unref?.();

  sweepTimer = setInterval(() => {
    void runSafetySweeps();
  }, 2000);
  sweepTimer.unref?.();

  logger.info('Async dispatch worker started', {
    poll_ms: env.dispatchPollMs,
    concurrency: env.dispatchWorkerConcurrency,
    offer_timeout_s: env.offerTimeoutSeconds,
    rider_offline_s: env.riderOfflineSeconds,
  });
}

export function stopDispatchWorker() {
  running = false;
  registerDispatchWakeup(null);
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

/**
 * Trigger an immediate drain cycle (helpful in deterministic tests).
 */
export async function runWorkerTick() {
  const wasRunning = running;
  running = true;
  try {
    await drainQueue();
    await sweepExpiredOffers();
  } finally {
    running = wasRunning;
  }
}
