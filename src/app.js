import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { requestIdMiddleware } from './middleware/requestId.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { rateLimit } from './middleware/rateLimit.js';
import { openApiSpec } from './docs/openapi.js';
import healthRoutes from './routes/healthRoutes.js';
import authRoutes from './routes/authRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import riderRoutes from './routes/riderRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import supportRoutes from './routes/supportRoutes.js';
import opsRoutes from './routes/opsRoutes.js';
import evalRoutes from './routes/evalRoutes.js';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);

  // Relax CSP slightly only for Swagger UI assets
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );
  app.use(cors());
  app.use(requestIdMiddleware);

  // Mount raw-body webhook route BEFORE express.json() so HMAC verifies exact raw bytes!
  app.use('/api/payments', paymentRoutes);

  // Standard JSON body parsing for all remaining routes
  app.use(express.json({ limit: '1mb' }));

  // Generous global baseline rate limit (high enough for 100-rider / 300-order simulator)
  app.use('/api', rateLimit({ name: 'api_global', windowMs: 60_000, max: 5000 }));

  // Landing page (clean overview when opening the live URL in a browser)
  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'Tomato Live — Order Dispatch & Live Tracking Backend',
      status: 'running',
      docs: '/docs',
      openapi: '/openapi.json',
      health: '/health',
      endpoints: {
        auth: '/api/auth',
        orders: '/api/orders',
        riders: '/api/riders',
        payments_webhook: '/api/payments/webhook',
        support: '/api/support/ask',
        ops: '/api/ops',
        eval_actors: '/api/eval/actors',
      },
    });
  });

  app.use('/health', healthRoutes);
  app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, { customSiteTitle: 'Tomato Live API Docs' }));

  app.use('/api/auth', authRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/ops', opsRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
