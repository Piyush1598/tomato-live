# 20-Minute AI Walkthrough Prep Guide (For Piyush)

The walkthrough is **50% of your final score**. Read this once, keep the files open next to you, and answer clearly in your own words.

---

## The 3-Line Pitch (Also paste this in the submission box!)
> I built **Tomato Live**, a Node.js + Express + PostgreSQL (+ optional Redis) backend for high-concurrency order dispatch and live tracking. Orders move through a strict payment-gated state machine with idempotency keys, HMAC-SHA256 webhook verification, and a transactional outbox queue worker that uses PostgreSQL row locks (`FOR UPDATE`) and partial unique indexes so zero orders are ever double-assigned or over-capacity. It also streams live rider locations and dynamic ETAs over SSE, includes tool-calling AI support with delay classification, plus route-compatible batching, surge-aware assignment, and rate limiting.

---

## Expected Walkthrough Questions & Exact Answers

### 1. "How do you prevent double assignment when two riders accept at the same time?"
Point to: [`src/services/dispatchService.js`](./src/services/dispatchService.js) (`acceptOffer`) and [`src/db/schema.sql`](./src/db/schema.sql).
- **Layer 1 (Worker):** Moving an order to `READY` only puts a `DISPATCH_ORDER` row in `dispatch_jobs` (transactional outbox). The worker claims jobs with `FOR UPDATE SKIP LOCKED` so two workers never process the same order.
- **Layer 2 (Single active offer):** A partial unique index `idx_offers_one_pending_per_order` ensures only ONE `PENDING` offer exists for an order at any instant.
- **Layer 3 (Atomic transaction + lock order):** Inside `acceptOffer()`, we open a transaction and always lock rows in the **exact same order**: `orders` → `dispatch_offers` → `riders` (`FOR UPDATE`). That prevents deadlocks AND serializes racing requests. Inside the lock we verify `offer.status === 'PENDING'`, `expires_at > NOW()`, `order.rider_id IS NULL`, and `active_order_count < capacity`.
- **Layer 4 (DB hard stop):** Even if application code ever had a bug, PostgreSQL has:
  - `UNIQUE (order_id) WHERE status = 'ACCEPTED'` (impossible to assign two riders)
  - `CHECK (active_order_count <= capacity)` (impossible to overload a rider)

### 2. "What happens if a rider accepts AFTER the 30-second timeout?"
Point to: [`src/services/dispatchService.js`](./src/services/dispatchService.js) (`acceptOffer` + `expireOffer`).
- We check `(expires_at <= NOW())` using **PostgreSQL's clock** (never the client's phone clock).
- Even if the background sweeper hasn't run yet at 30.5 seconds, `acceptOffer()` catches it immediately.
- **Important detail:** Inside the transaction, we **commit** updating the offer to `EXPIRED` and inserting a new `DISPATCH_ORDER` job (we do NOT throw inside the transaction and accidentally roll that back!), wake up the worker immediately, and THEN return HTTP `410 Gone` (`OFFER_EXPIRED`).
- The worker picks the next nearest eligible rider excluding anyone already in `dispatch_offers` for that order.

### 3. "How do high-frequency location writes (every 5 seconds) scale?"
Point to: [`src/services/locationService.js`](./src/services/locationService.js).
- For 2,000 active riders pinging every 5 seconds, that's ~400 writes/sec.
- **With Redis (`REDIS_URL`):** `POST /api/riders/:id/location` writes in-memory using `GEOADD riders:geo lng lat riderId` (`O(log N)`) and sets a `rider:seen:<id>` key with a **60-second TTL** (`EX 60`). Finding nearby riders uses `GEOSEARCH ... BYRADIUS ... ASC`, which is sub-millisecond and filters out silent riders automatically.
- **Without Redis (fallback):** We maintain a B-tree index on `(lat, lng)` in PostgreSQL and run a fast bounding-box `BETWEEN` query before calculating exact Haversine distance.
- **If it scaled to 50,000+ riders:** We'd switch PostgreSQL location writes to async write-behind batching (flush dirty coordinates from Redis every 5–15 seconds) and keep Redis as the hot real-time store.

### 4. "Why did you verify the payment webhook using `express.raw()`?"
Point to: [`src/app.js`](./src/app.js) and [`src/utils/hmac.js`](./src/utils/hmac.js).
- If `express.json()` parses and re-stringifies JSON, whitespace or key ordering can change — which breaks the HMAC-SHA256 signature!
- So we mount `/api/payments` **before** `express.json()` with `express.raw({ type: 'application/json' })` to verify the **exact raw bytes**.
- We also check:
  1. Timestamp age ≤ 300s (blocks replay attacks)
  2. `crypto.timingSafeEqual` (blocks timing attacks)
  3. `INSERT INTO webhook_events ... ON CONFLICT (event_id) DO NOTHING` (makes duplicate event deliveries idempotent).

### 5. "How do you guarantee AI support never invents an order status?"
Point to: [`src/services/supportService.js`](./src/services/supportService.js).
- We expose 4 strict read-only tools: `get_order_status`, `get_rider_eta`, `get_dispatch_history`, and `classify_delay_reason`.
- Every tool query is forced to use the authenticated caller's authorized `order_id` (so prompt injection cannot read someone else's order).
- When `LLM_API_KEY` is configured, the LLM calls those tools in a loop at temperature `0.1`, and a guardrail checks that the final reply matches the real DB status before returning. If the key isn't set or the LLM fails, we fall back to a deterministic formatter using those exact same tool outputs.

### 6. "How does idempotent order creation work under parallel duplicate requests?"
Point to: [`src/services/orderService.js`](./src/services/orderService.js).
- `orders` has a partial unique index on `(customer_id, idempotency_key)`.
- We compute a SHA-256 hash of the order payload (`restaurant_id`, `items`, `total`, `dropoff`).
- We run `INSERT ... ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`.
- If `rows.length === 0`, a concurrent request won the insert, so we fetch that row: same payload hash → return `200` with the original order; different payload hash → return `409 IDEMPOTENCY_KEY_REUSED`.

### 7. "Explain one real bug you hit and fixed while building this."
- When running our parallel idempotency test (`Promise.all` firing two identical `POST /api/orders`), the second request threw a foreign key error on `order_events`.
- Cause: in embedded PGlite, `rowCount` was `undefined` on `INSERT ... ON CONFLICT DO NOTHING RETURNING *`, so `insertRes.rowCount === 0` evaluated to `false` and tried to insert an `order_events` row for an order ID that wasn't inserted.
- Fix: checked `insertRes.rows.length === 0` AND added a `normalizePgLiteResult()` wrapper in `src/db/index.js` so `rowCount` behaves identically in both `pg` and PGlite.

### 8. "Why SSE instead of WebSockets?"
- Live tracking is mostly one-way push (server → customer). SSE works over plain HTTP, reconnects automatically, passes cleanly through Render/Cloudflare proxies, and uses `X-Accel-Buffering: no` plus a 15-second `: heartbeat` comment so idle streams don't drop.
- For browser `EventSource` (which can't attach custom headers), our auth middleware accepts `?token=<jwt>` specifically on `/track` endpoints.

### 9. "How do your bonus features work?"
- **Batching:** `src/services/batchingService.js` checks riders with `active_order_count === 1` and `capacity >= 2`. If the new order's pickup is within 1.5 km (2.5 km in surge) and dropoff is within 2.5 km (3.5 km in surge), it marks `is_batch_offer = true`.
- **Surge-aware:** `src/services/surgeService.js` computes `unassigned READY orders / free rider slots`. During HIGH/PEAK surge, it expands the dispatch radius (up to 15 km), encourages batching, and adds a realistic ETA buffer.
- **Rate limiting:** `src/middleware/rateLimit.js` uses fixed/sliding window counters (Redis `INCR`+`PEXPIRE` when available, memory fallback) returning `429` and standard `X-RateLimit-*` headers.
