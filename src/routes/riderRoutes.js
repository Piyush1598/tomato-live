import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { Errors } from '../utils/errors.js';
import {
  findNearbyRiders,
  getRiderLocation,
  updateRiderLocation,
} from '../services/locationService.js';
import {
  acceptOffer,
  getPendingOffersForRider,
  rejectOffer,
} from '../services/dispatchService.js';

const router = Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional().nullable(),
  speed_kmh: z.number().min(0).max(150).optional().nullable(),
});

const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().min(0.1).max(50).optional(),
});

function ensureRiderAccess(req) {
  if (req.user.role !== 'admin' && req.user.id !== req.params.id) {
    throw Errors.forbidden('You can only access your own rider resources');
  }
}

// GET /api/riders/nearby?lat=...&lng=...&radius_km=5
router.get(
  '/nearby',
  authenticate,
  requireRole('admin', 'restaurant'),
  validate({ query: nearbyQuerySchema }),
  async (req, res, next) => {
    try {
      const riders = await findNearbyRiders({
        lat: req.query.lat,
        lng: req.query.lng,
        radiusKm: req.query.radius_km || 5,
      });
      res.json({ count: riders.length, riders });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/riders/:id/location (high-frequency 5s pings)
router.post(
  '/:id/location',
  authenticate,
  requireRole('rider', 'admin'),
  validate({ body: locationSchema }),
  async (req, res, next) => {
    try {
      ensureRiderAccess(req);
      const result = await updateRiderLocation(req.params.id, {
        lat: req.body.lat,
        lng: req.body.lng,
        heading: req.body.heading ?? null,
        speed_kmh: req.body.speed_kmh ?? null,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/riders/:id/location
router.get(
  '/:id/location',
  authenticate,
  requireRole('rider', 'admin', 'restaurant'),
  async (req, res, next) => {
    try {
      if (req.user.role === 'rider' && req.user.id !== req.params.id) {
        throw Errors.forbidden('You can only view your own location');
      }
      const location = await getRiderLocation(req.params.id);
      if (!location) {
        throw Errors.notFound(`Rider '${req.params.id}' not found`);
      }
      res.json(location);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/riders/:id/offers  (Exact eval contract: { offers: [{ offer_id, order_id }] })
router.get(
  '/:id/offers',
  authenticate,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      ensureRiderAccess(req);
      const offers = await getPendingOffersForRider(req.params.id);
      res.json({ offers });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/riders/:id/offers/:offerId/accept
router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      ensureRiderAccess(req);
      const result = await acceptOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/riders/:id/offers/:offerId/reject
router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      ensureRiderAccess(req);
      const result = await rejectOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
