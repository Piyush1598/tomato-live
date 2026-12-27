import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { withTransaction } from '../db/index.js';
import { Errors } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { signToken } from '../middleware/auth.js';
import { seedRiderLocation } from '../services/locationService.js';

const router = Router();

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

// Precompute one hash once so spawning 100+ eval actors takes milliseconds instead of seconds
let cachedEvalPasswordHash = null;
async function getEvalPasswordHash() {
  if (!cachedEvalPasswordHash) {
    cachedEvalPasswordHash = await bcrypt.hash('eval-actor-password', 8);
  }
  return cachedEvalPasswordHash;
}

/**
 * Exact automated evaluation test hook:
 *   POST /api/eval/actors
 *   Body: { riders: n, restaurants: n, customers: n, near: { lat, lng }, rider_capacity: 2 }
 *   Returns: { riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }
 *
 * Guarded by env flag ENABLE_EVAL_HOOKS=true.
 */
router.post('/actors', validate({ body: actorsSchema }), async (req, res, next) => {
  if (!env.enableEvalHooks) {
    return next(Errors.forbidden('Evaluation hooks are disabled on this environment'));
  }

  try {
    const { riders: riderCount, restaurants: restCount, customers: custCount, near, rider_capacity } = req.body;
    const passwordHash = await getEvalPasswordHash();
    const runTag = crypto.randomUUID().slice(0, 8);

    const created = await withTransaction(async (client) => {
      const riders = [];
      const restaurants = [];
      const customers = [];

      for (let i = 0; i < riderCount; i++) {
        const id = crypto.randomUUID();
        const email = `eval-rider-${runTag}-${i}@tomato.test`;
        const name = `Eval Rider ${i + 1}`;
        // Spread slightly within ~250m of `near` so every rider starts close & online
        const jitterLat = near.lat + ((i % 7) - 3) * 0.0005;
        const jitterLng = near.lng + ((Math.floor(i / 7) % 7) - 3) * 0.0005;

        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, 'rider')`,
          [id, email, passwordHash, name]
        );
        await client.query(
          `INSERT INTO riders (id, capacity, active_order_count, is_online, last_seen_at)
           VALUES ($1, $2, 0, TRUE, NOW())`,
          [id, rider_capacity]
        );
        await client.query(
          `INSERT INTO rider_locations (rider_id, lat, lng, speed_kmh, updated_at)
           VALUES ($1, $2, $3, $4, NOW())`,
          [id, jitterLat, jitterLng, env.locationDefaultSpeedKmh]
        );

        const token = signToken({ id, email, name, role: 'rider' });
        riders.push({ id, token, capacity: rider_capacity, lat: jitterLat, lng: jitterLng });
      }

      for (let i = 0; i < restCount; i++) {
        const id = crypto.randomUUID();
        const email = `eval-rest-${runTag}-${i}@tomato.test`;
        const name = `Eval Restaurant ${i + 1}`;
        const jitterLat = near.lat + ((i % 5) - 2) * 0.0004;
        const jitterLng = near.lng + ((Math.floor(i / 5) % 5) - 2) * 0.0004;

        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, 'restaurant')`,
          [id, email, passwordHash, name]
        );
        await client.query(
          `INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)`,
          [id, name, jitterLat, jitterLng]
        );

        const token = signToken({ id, email, name, role: 'restaurant' });
        restaurants.push({ id, token });
      }

      for (let i = 0; i < custCount; i++) {
        const id = crypto.randomUUID();
        const email = `eval-cust-${runTag}-${i}@tomato.test`;
        const name = `Eval Customer ${i + 1}`;

        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, 'customer')`,
          [id, email, passwordHash, name]
        );

        const token = signToken({ id, email, name, role: 'customer' });
        customers.push({ id, token });
      }

      return { riders, restaurants, customers };
    });

    // Also mirror seeded rider positions into Redis GEO if connected
    await Promise.all(created.riders.map((r) => seedRiderLocation(r.id, r.lat, r.lng)));

    res.status(201).json({
      riders: created.riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
      restaurants: created.restaurants,
      customers: created.customers,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
