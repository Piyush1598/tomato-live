# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency backend built with **Node.js + Express + PostgreSQL (+ optional Redis)** for real-time food delivery order dispatch, rider location tracking, signed payment webhooks, SSE live tracking with dynamic ETA, and grounded tool-calling AI support.

> **Interactive API Docs:** `/docs` (OpenAPI 3.0 spec at `/openapi.json`)  
> **Health Check:** `/health`

---

## Feature Status

| ID | Feature | Status | Details |
|---|---|---|---|
| **M1** | Auth, roles, validation & consistent errors | Done | JWT auth (`customer`, `restaurant`, `rider`, `admin`), `bcryptjs`, Zod validation, `{ error: { code, message, details, request_id } }` |
| **M2** | Order state machine & idempotency | Done | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules; `Idempotency-Key` with SHA-256 request hash & DB unique index |
| **M3** | High-frequency rider locations & offline detection | Done | `POST /api/riders/:id/location` (Redis `GEOADD` + TTL when `REDIS_URL` set, indexed PostgreSQL `rider_locations` fallback); riders silent > 60s automatically go offline |
| **M4** | Async dispatch worker & race-free locking | Done | Transactional outbox (`dispatch_jobs`) + `FOR UPDATE SKIP LOCKED` worker (never inside HTTP request); 30s offer timeout with automatic re-dispatch; global lock ordering + DB partial unique indexes guarantee zero double assignments & strict capacity enforcement |
| **M5** | Realtime live tracking & dynamic ETA | Done | SSE stream at `GET /api/orders/:id/track` (`snapshot`, `status`, `offer`, `assignment`, `location`, `payment`, 15s heartbeat); Redis Pub/Sub multi-instance fanout with in-process fallback |
| **M6** | Signed payment webhook | Done | Raw-body HMAC-SHA256 verification (`X-Signature: t=<unix>,v1=<hex>`), constant-time compare (`timingSafeEqual`), 300s replay window, idempotent `webhook_events` ledger; orders cannot move to `ACCEPTED` until `PAID` |
| **M7** | AI support & delay classification | Done | `POST /api/support/ask` uses real DB tool calls (`get_order_status`, `get_rider_eta`, `get_dispatch_history`, `classify_delay_reason`) with Gemini/OpenAI function-calling when `LLM_API_KEY` is set and deterministic grounded tool fallback otherwise; `GET /api/ops/delays` reports delay breakdown for ops |
| **G1** | Dispatch race integration tests | Done | `npm test` verifies 20 parallel accepts (1 winner), late accept after timeout (410 + re-dispatch), batching + capacity enforcement, forged/replayed webhooks, SSE, and AI support |
| **G2** | Load & concurrency simulator | Done | `scripts/simulator.js` spawns 100 moving riders and 200/300 orders, signs webhooks, reports p50/p95 dispatch latency & verifies 0 double assignments / 0 capacity violations |
| **Bonus** | Batching 2 orders on one route | Done | `src/services/batchingService.js` pairs compatible orders for riders with `capacity >= 2` based on pickup & dropoff proximity/detour |
| **Bonus** | Surge-aware assignment | Done | `src/services/surgeService.js` computes real-time demand/supply ratio (`GET /api/ops/surge`), expands dispatch radius & adjusts batching/ETA under surge |
| **Bonus** | Rate limiting | Done | `src/middleware/rateLimit.js` sliding-window limiter (Redis atomic `INCR`+`PEXPIRE` with in-memory fallback) with `X-RateLimit-*` headers and `429` error responses |

---

## Tech Stack

- **Runtime:** Node.js `>= 20` (ESM, plain JavaScript — no build step)
- **API Framework:** Express 4, Zod validation, Swagger UI (`/docs`), Helmet, CORS
- **Database:** PostgreSQL (`pg`) in production; embedded `@electric-sql/pglite` (real Postgres 16 WASM) automatically when `DATABASE_URL` is blank for zero-setup local dev & tests
- **Cache / Geo / PubSub (optional):** Redis (`ioredis`) via `REDIS_URL` — seamlessly falls back to PostgreSQL spatial bounding-box index + in-process fanout if omitted
- **Realtime:** Server-Sent Events (`GET /api/orders/:id/track`, supports `Authorization: Bearer <token>` and `?token=<token>` for browser `EventSource`)
- **AI Support:** Gemini or OpenAI function-calling over strict read-only DB tools, with zero-hallucination deterministic tool fallback

---

## Local Setup

```bash
npm install
cp .env.example .env
npm run seed    # optional: creates demo accounts
npm start       # http://localhost:3000 (Swagger docs at /docs)
```

> Leave `DATABASE_URL` empty to run immediately with embedded PGlite, or set it to any PostgreSQL connection string (`postgres://...`).

### Demo Test Logins (after `npm run seed`)

| Role | Email | Password |
|---|---|---|
| Admin / Ops | `admin@tomato.dev` | `password123` |
| Customer | `customer@tomato.dev` | `password123` |
| Restaurant | `restaurant@tomato.dev` | `password123` |
| Rider 1 (cap 2) | `rider1@tomato.dev` | `password123` |
| Rider 2 (cap 2) | `rider2@tomato.dev` | `password123` |

---

## Exact Evaluation Contracts & Test Hooks

| Endpoint | Purpose |
|---|---|
| `POST /api/eval/actors` | Enabled via `ENABLE_EVAL_HOOKS=true`. Creates `riders`, `restaurants`, `customers` near `{ lat, lng }` with `rider_capacity` and returns JWT tokens. |
| `POST /api/orders` | Requires `Idempotency-Key` header. Returns Order JSON with `id`, `status`, `total`. |
| `POST /api/orders/:id/status` | State machine transition. Moving to `ACCEPTED` requires `payment_status === 'PAID'`. Moving to `READY` enqueues async dispatch job. |
| `POST /api/riders/:id/location` | High-frequency GPS ping (`{ lat, lng, heading?, speed_kmh? }`). Updates ETA and pushes live SSE events. |
| `GET /api/riders/:id/offers` | Returns `{ offers: [{ offer_id, order_id, ... }] }` for pending non-expired offers. |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic accept preventing double assignment, over-capacity, offline accept, and late accept after 30s timeout. |
| `POST /api/payments/webhook` | Raw-body HMAC-SHA256 verification using `PAYMENT_WEBHOOK_SECRET` (set to `whsec_aiopen_r2_test` on deployment) and `X-Signature: t=<unix>,v1=<hex>`. |
| `GET /api/orders/:id` | Returns Order JSON including `id`, `status`, `total`, `rider_location`, `eta_minutes`, and `events`. |
| `GET /api/orders/:id/track` | SSE live tracking stream (`snapshot`, `status`, `offer`, `assignment`, `location`, `payment`). |
| `POST /api/support/ask` | Grounded Q&A via real DB tool calls + delay reason classification. |
| `GET /docs` | Interactive OpenAPI 3.0 Swagger UI. |

---

## Running Tests & Simulator

### 1. Integration & Concurrency Race Tests (G1)
```bash
npm test
```

### 2. Load Simulator (G2)
Start the server, then run:
```bash
# Default: 100 moving riders, 200 orders
npm run simulate

# Mirror full eval stress test: 100 riders, 300 orders against live URL
node scripts/simulator.js --url https://your-live-url.onrender.com --riders 100 --orders 300 --duration 120
```

---

## Environment Variables

See [`.env.example`](./.env.example). Key variables for production deployment:

| Variable | Recommended Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | PostgreSQL connection URL (e.g. **Neon** free tier — does not expire after 30 days) |
| `DATABASE_SSL` | `true` |
| `REDIS_URL` | Optional **Upstash** free Redis URL (`rediss://...`) |
| `JWT_SECRET` | Long random string |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (required by automated evaluator) |
| `ENABLE_EVAL_HOOKS` | `true` (required by automated evaluator) |
| `LLM_PROVIDER` | `gemini` or `openai` (optional) |
| `LLM_API_KEY` | Your API key (optional; falls back cleanly to deterministic DB tools) |

---

## Free Cloud Deployment (Stays Up Past 31 Jan)

1. **PostgreSQL (Neon — free, never expires):** Create a project at [neon.tech](https://neon.tech) and copy the `DATABASE_URL`. *(Note: Render's free Postgres expires after 30 days, so Neon is safer for keeping the link live until 31 Jan.)*
2. **Redis (Upstash — optional, free):** Create a Redis DB at [upstash.com](https://upstash.com) and copy the `rediss://...` `REDIS_URL`.
3. **API Hosting (Render — free):** Connect your new public GitHub repo on [render.com](https://render.com) → **Blueprint** (reads `render.yaml` automatically) or **New Web Service** (`npm install --omit=dev`, start command `node src/server.js`), paste `DATABASE_URL`, `REDIS_URL`, and optional `LLM_API_KEY`.
4. **Verify live link** in an incognito window:
   - `https://<your-app>/health` → `{ "status": "ok", "database": "postgres" }`
   - `https://<your-app>/docs` → Swagger UI loads cleanly

---

## AI Usage Log

This project was built using AI coding assistance (**Antigravity**) for architecture scaffolding, boilerplate routes, test suites, simulator scripts, and documentation, with every critical design decision reviewed and tested:
- Designed and validated the PostgreSQL locking order (`orders -> dispatch_offers -> riders`), partial unique indexes (`one_pending`, `one_accepted`), and transactional outbox queue.
- Verified raw-body HMAC-SHA256 webhook middleware ordering (`express.raw()` before `express.json()`), replay window checks, and idempotency ledger.
- Fixed a real concurrency/compatibility bug discovered by our parallel idempotency test (`INSERT ... ON CONFLICT DO NOTHING` + `rowCount` normalization for PGlite).
- Verified all 11 automated tests covering M1–M7, 20-way parallel accept races, late accept after timeout, batching, capacity limits, and surge metrics.
