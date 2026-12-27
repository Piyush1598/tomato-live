import express, { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { Errors } from '../utils/errors.js';
import { createMockPaymentIntent, processPaymentWebhook } from '../services/paymentService.js';

const router = Router();

/**
 * Raw body middleware is ONLY mounted on POST /api/payments/webhook so HMAC-SHA256
 * is computed over the exact wire bytes sent by the payment provider.
 */
router.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  async (req, res, next) => {
    try {
      const signatureHeader = req.headers['x-signature'];
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : req.rawBody
          ? req.rawBody
          : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

      if (!signatureHeader || typeof signatureHeader !== 'string') {
        return next(Errors.unauthorized('Missing X-Signature header'));
      }

      const result = await processPaymentWebhook({ rawBody, signatureHeader });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

// Helper endpoint to create a mock payment intent for demos/clients
router.post(
  '/intent',
  authenticate,
  express.json(),
  validate({ body: z.object({ order_id: z.string().min(1) }) }),
  async (req, res, next) => {
    try {
      const intent = await createMockPaymentIntent(req.body.order_id);
      res.status(201).json(intent);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
