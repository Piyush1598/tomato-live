import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.js';
import { query } from '../db/index.js';
import { getSurgeMetrics } from '../services/surgeService.js';
import { getOpsDelayReport } from '../services/delayClassifier.js';
import { getActiveSubscriberCount } from '../services/realtimeService.js';

const router = Router();

// GET /api/ops/surge (live surge multiplier & demand/supply ratio)
router.get('/surge', authenticate, requireRole('admin', 'restaurant'), async (req, res, next) => {
  try {
    const metrics = await getSurgeMetrics();
    res.json(metrics);
  } catch (err) {
    next(err);
  }
});

// GET /api/ops/delays (delay reason classification report across active orders)
router.get('/delays', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const report = await getOpsDelayReport();
    res.json(report);
  } catch (err) {
    next(err);
  }
});

// GET /api/ops/metrics (concise live dispatch & queue health snapshot)
router.get('/metrics', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const [ordersRes, ridersRes, jobsRes, offersRes] = await Promise.all([
      query(`SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`),
      query(`SELECT COUNT(*) FILTER (WHERE is_online)::int AS online, COUNT(*)::int AS total FROM riders`),
      query(`SELECT status, COUNT(*)::int AS count FROM dispatch_jobs GROUP BY status`),
      query(`SELECT status, COUNT(*)::int AS count FROM dispatch_offers GROUP BY status`),
    ]);
    const surge = await getSurgeMetrics();
    res.json({
      orders_by_status: Object.fromEntries(ordersRes.rows.map((r) => [r.status, r.count])),
      riders: ridersRes.rows[0] || { online: 0, total: 0 },
      dispatch_jobs_by_status: Object.fromEntries(jobsRes.rows.map((r) => [r.status, r.count])),
      offers_by_status: Object.fromEntries(offersRes.rows.map((r) => [r.status, r.count])),
      active_sse_subscribers: getActiveSubscriberCount(),
      surge,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
