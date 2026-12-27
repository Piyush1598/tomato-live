export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'High-concurrency order dispatch and live delivery tracking backend. Features idempotent order creation, strict state machine enforcement, HMAC-SHA256 payment webhooks, Redis GEO / PostgreSQL spatial rider tracking with 60s offline detection, async queue-driven dispatch with zero double-assignment guarantees, SSE live tracking with dynamic ETA, tool-calling AI support, route-compatible order batching, surge-aware assignment, and rate limiting.',
  },
  servers: [
    { url: '/', description: 'Current deployment' },
    { url: 'http://localhost:3000', description: 'Local development server' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'INVALID_TRANSITION' },
              message: { type: 'string', example: 'Cannot transition order from PLACED to DELIVERED' },
              details: { nullable: true },
              request_id: { type: 'string', nullable: true },
            },
          },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          rider_id: { type: 'string', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: {
            type: 'string',
            enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'],
          },
          dispatch_status: {
            type: 'string',
            enum: ['UNASSIGNED', 'QUEUED', 'OFFERED', 'ASSIGNED', 'EXHAUSTED'],
          },
          total: { type: 'number', example: 350.0 },
          eta_minutes: { type: 'integer', example: 18 },
          surge_multiplier: { type: 'number', example: 1.0 },
          is_batched: { type: 'boolean', example: false },
        },
      },
    },
  },
  tags: [
    { name: 'Health', description: 'Service status' },
    { name: 'Auth', description: 'Registration, login, and role-based JWT identity' },
    { name: 'Orders', description: 'Idempotent order creation, state machine, and SSE live tracking' },
    { name: 'Riders', description: 'High-frequency location pings and offer accept/reject' },
    { name: 'Payments', description: 'Signed HMAC-SHA256 webhook processing' },
    { name: 'AI Support', description: 'Grounded tool-calling order support & delay classification' },
    { name: 'Ops', description: 'Surge metrics, delay analytics, and system metrics' },
    { name: 'Eval', description: 'Automated evaluation test hooks (gated by ENABLE_EVAL_HOOKS)' },
  ],
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Health check and enabled feature flags',
        responses: { 200: { description: 'Service healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user (customer, restaurant, rider, or admin)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
                  lat: { type: 'number', example: 22.7196 },
                  lng: { type: 'number', example: 75.8577 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'User created with JWT token' },
          409: { description: 'Email already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated with JWT token' },
          401: { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get current authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'User profile' } },
      },
    },
    '/api/orders': {
      get: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated user',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'List of orders' } },
      },
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Unique client key preventing duplicate order creation',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        qty: { type: 'integer' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  total: { type: 'number', example: 250 },
                  dropoff: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 22.725 },
                      lng: { type: 'number', example: 75.865 },
                      address: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          200: { description: 'Idempotent replay returning original order' },
          409: { description: 'Idempotency key reused with a different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details with live rider location, ETA, and audit events',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: { description: 'Order object', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          404: { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status (enforces state machine, payment gate, and async dispatch queueing)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order status updated' },
          409: { description: 'Illegal transition, payment required, or missing rider' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' }, description: 'Optional JWT for browser EventSource' },
        ],
        responses: {
          200: { description: 'SSE stream emitting snapshot, status, offer, assignment, location, and payment events' },
        },
      },
    },
    '/api/riders/nearby': {
      get: {
        tags: ['Riders'],
        summary: 'Find nearby online riders with available capacity',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'radius_km', in: 'query', required: false, schema: { type: 'number', default: 5 } },
        ],
        responses: { 200: { description: 'Nearby online riders sorted by distance' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (expected every 5 seconds)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 22.7201 },
                  lng: { type: 'number', example: 75.8582 },
                  heading: { type: 'number', example: 90 },
                  speed_kmh: { type: 'number', example: 28 },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Location recorded and active order ETAs broadcast via SSE' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active non-expired dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'Active pending offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string' },
                          order_id: { type: 'string' },
                          distance_km: { type: 'number' },
                          expires_at: { type: 'string', format: 'date-time' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer (prevents double assignment and over-capacity)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Rider assigned to order' },
          409: { description: 'Order already assigned, offer not pending, rider offline, or rider at capacity' },
          410: { description: 'Offer expired after 30s timeout and moved to next rider' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a pending offer and immediately re-queue dispatch for the next rider',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Offer rejected and order re-queued' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Process HMAC-SHA256 signed payment webhook idempotently',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Format: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_123' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number', example: 250 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Webhook accepted (idempotent on duplicate event id)' },
          401: { description: 'Missing, forged, or replayed signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Answer order questions strictly from real DB tool calls and classify delay reason',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Grounded answer with delay classification and invoked tool list' } },
      },
    },
    '/api/ops/surge': {
      get: {
        tags: ['Ops'],
        summary: 'Current surge multiplier and demand-to-supply ratio',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Surge metrics' } },
      },
    },
    '/api/ops/delays': {
      get: {
        tags: ['Ops'],
        summary: 'Delay reason classification across all active orders',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Delay breakdown report' } },
      },
    },
    '/api/ops/metrics': {
      get: {
        tags: ['Ops'],
        summary: 'Live operational metrics snapshot',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Metrics snapshot' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Bulk-create test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', example: 10 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 5 },
                  near: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Seeded actors with JWT tokens' },
          403: { description: 'Eval hooks disabled' },
        },
      },
    },
  },
};
