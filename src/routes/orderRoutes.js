import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { rateLimit } from '../middleware/rateLimit.js';
import {
  createOrder,
  getOrderById,
  listOrdersForActor,
  transitionOrderStatus,
} from '../services/orderService.js';
import { subscribeOrderTrack } from '../services/realtimeService.js';

const router = Router();

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().min(1).optional(),
        qty: z.number().int().min(1).optional(),
        quantity: z.number().int().min(1).optional(),
        price: z.number().min(0).optional(),
      })
    )
    .optional(),
  total: z.number().positive().optional(),
  pickup: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  dropoff: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      address: z.string().max(300).optional(),
    })
    .optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
  delivery_address: z.string().max(300).optional(),
});

const statusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

// POST /api/orders (requires Idempotency-Key header)
router.post(
  '/',
  authenticate,
  requireRole('customer', 'admin'),
  rateLimit({ name: 'orders_create', windowMs: 60_000, max: 1000 }),
  validate({ body: createOrderSchema }),
  async (req, res, next) => {
    try {
      const idempotencyKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
      const { order, idempotentReplay } = await createOrder({
        customerId: req.user.id,
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : '',
        payload: req.body,
      });
      res.setHeader('X-Idempotent-Replay', idempotentReplay ? 'true' : 'false');
      res.status(idempotentReplay ? 200 : 201).json(order);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/orders (list caller's orders)
router.get('/', authenticate, async (req, res, next) => {
  try {
    const orders = await listOrdersForActor(req.user, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit,
    });
    res.json({ orders });
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/:id
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const order = await getOrderById(req.params.id, { actor: req.user });
    res.json(order);
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/:id/status
router.post(
  '/:id/status',
  authenticate,
  validate({ body: statusSchema }),
  async (req, res, next) => {
    try {
      const updated = await transitionOrderStatus({
        orderId: req.params.id,
        targetStatus: req.body.status,
        actor: req.user,
        reason: req.body.reason || null,
      });
      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/orders/:id/track (SSE live tracking + dynamic ETA)
router.get('/:id/track', authenticate, async (req, res, next) => {
  try {
    const order = await getOrderById(req.params.id, { actor: req.user });
    const snapshot = {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      dispatch_status: order.dispatch_status,
      rider_id: order.rider_id,
      rider_location: order.rider_location
        ? {
            lat: order.rider_location.lat,
            lng: order.rider_location.lng,
            speed_kmh: order.rider_location.speed_kmh,
            is_online: order.rider_location.is_online,
          }
        : null,
      eta_minutes: order.eta_minutes,
      distance_km: order.distance_km,
      leg: order.eta_leg,
      ts: new Date().toISOString(),
    };
    subscribeOrderTrack(req, res, order.id, snapshot);
  } catch (err) {
    next(err);
  }
});

export default router;
