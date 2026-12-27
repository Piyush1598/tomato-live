import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { askSupport } from '../services/supportService.js';

const router = Router();

const askSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(2).max(500),
});

router.post(
  '/ask',
  authenticate,
  rateLimit({ name: 'support_ask', windowMs: 60_000, max: 60 }),
  validate({ body: askSchema }),
  async (req, res, next) => {
    try {
      const result = await askSupport({
        orderId: req.body.order_id,
        question: req.body.question,
        actor: req.user,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
