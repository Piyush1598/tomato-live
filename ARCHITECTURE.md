# Tomato Live — Architecture & Design Decisions

## 1. High-Level System Architecture

```mermaid
flowchart LR
  subgraph Clients
    Cust["Customer App"]
    Rest["Restaurant App"]
    Rider["Rider App (5s GPS pings)"]
    Pay["Payment Provider"]
    Ops["Ops / Admin"]
  end

  subgraph API["Tomato Live Node.js / Express Service"]
    HTTP["REST API + Zod Validation + JWT RBAC + Rate Limiter"]
    WH["Webhook Route (raw body HMAC-SHA256)"]
    SSE["SSE Realtime Gateway (/api/orders/:id/track)"]
    AI["AI Support Engine (DB Tool Calls + Delay Classifier)"]
    Worker["Async Dispatch Worker (FOR UPDATE SKIP LOCKED)"]
  end

  subgraph Data["Data & Messaging Layer"]
    PG["PostgreSQL (Orders, Outbox Queue, Offers, Locks, Audit Log)"]
    Redis["Redis (GEO Index, 60s Heartbeat TTL, Pub/Sub, Rate Limit) [Optional]"]
  end

  Cust -->|POST /api/orders + Idempotency-Key| HTTP
  Rest -->|POST /api/orders/:id/status| HTTP
  Rider -->|POST /api/riders/:id/location| HTTP
  Rider -->|POST /api/riders/:id/offers/:offerId/accept| HTTP
  Pay -->|POST /api/payments/webhook| WH
  Cust -->|EventSource SSE| SSE
  Cust -->|POST /api/support/ask| AI
  Ops -->|GET /api/ops/*| HTTP

  HTTP --> PG
  WH --> PG
  HTTP --> Redis
  Worker -->|Poll & claim jobs| PG
  Worker -->|GEOSEARCH nearby riders| Redis
  Worker -->|Publish offer/assignment| SSE
  HTTP -->|Publish location/ETA/status| Redis
  Redis -->|Pub/Sub fanout| SSE
  AI -->|Read-only tool queries| PG
```

**Why one deployable with clear modules?**
- Keeps deployment simple and reliable on free-tier hosting while maintaining strict module boundaries (`routes/` → `services/` → `db/` / `cache/` / `workers/`).
- The dispatch worker runs **outside** the HTTP request lifecycle, reading from the durable `dispatch_jobs` transactional outbox table. It can be split into its own container/process simply by running it separately against the same PostgreSQL + Redis instance.

---

## 2. Order State Machine

```mermaid
stateDiagram-v2
  [*] --> PLACED: POST /api/orders (Idempotency-Key)
  PLACED --> ACCEPTED: payment_status == PAID (restaurant/admin)
  PLACED --> CANCELLED: customer/restaurant/admin
  ACCEPTED --> READY: restaurant/admin (+ transactional outbox job)
  ACCEPTED --> CANCELLED: restaurant/admin
  READY --> PICKED_UP: assigned rider/admin (rider_id required)
  READY --> CANCELLED: restaurant/admin (releases rider slot)
  PICKED_UP --> DELIVERED: assigned rider/admin (releases rider slot)
  DELIVERED --> [*]
  CANCELLED --> [*]
```

Illegal transitions (e.g. `PLACED → DELIVERED`, accepting an unpaid order, picking up without an assigned rider, cancelling after `DELIVERED`) are rejected atomically with `409 Conflict` and consistent error JSON.

---

## 3. Data Model & Integrity Constraints

| Table | Purpose | Key Constraints / Indexes |
|---|---|---|
| `users` | Auth identity & role (`customer`, `restaurant`, `rider`, `admin`) | `UNIQUE (email)` |
| `restaurants` | Pickup coordinates & avg prep time | `PK (id) FK → users` |
| `riders` | Capacity, live active order count, online heartbeat | `CHECK (active_order_count >= 0 AND active_order_count <= capacity)`, index on `(is_online, last_seen_at)` |
| `rider_locations` | Latest GPS position, heading & smoothed speed | `PK (rider_id)`, B-tree index `(lat, lng)` for bounding-box pre-filter |
| `orders` | Core order record, state timestamps, surge multiplier, batch flag | Partial `UNIQUE (customer_id, idempotency_key)` |
| `dispatch_offers` | Individual timed offers (30s TTL) to riders | Partial `UNIQUE (order_id) WHERE status = 'PENDING'`, Partial `UNIQUE (order_id) WHERE status = 'ACCEPTED'`, `UNIQUE (order_id, rider_id)` |
| `dispatch_jobs` | Durable transactional outbox queue (`DISPATCH_ORDER`, `EXPIRE_OFFER`) | Partial index `(status, run_at) WHERE status = 'PENDING'` |
| `order_events` | Immutable audit trail for state changes, dispatch & ETA analytics | Index `(order_id, created_at)` |
| `webhook_events` | Idempotency ledger for payment provider events | `PK (event_id)` |

---

## 4. Concurrency & Dispatch Safety (Walkthrough Highlights)

### A. How we prevent double assignment (Defense in Depth)
1. **Asynchronous single-offer protocol:** Transitioning an order to `READY` only writes a `DISPATCH_ORDER` job inside the same SQL transaction (**transactional outbox**). The HTTP request never chooses a rider.
2. **Race-free job claiming:** Workers claim jobs using `SELECT ... FOR UPDATE SKIP LOCKED`, so even multiple worker instances never process the same job twice.
3. **Global lock ordering:** `acceptOffer()` always locks rows in strict order: **`orders` → `dispatch_offers` → `riders`**, eliminating deadlocks when two riders or two offers contend simultaneously.
4. **Atomic conditional checks inside transaction:**
   - `offer.status === 'PENDING'`
   - `expires_at > NOW()` (checked against PostgreSQL's clock, never client clock!)
   - `order.status === 'READY' AND order.rider_id IS NULL`
   - `rider.active_order_count < rider.capacity`
   - `rider.is_online = TRUE` and `last_seen_at >= NOW() - 60s`
5. **Hard database invariants (last line of defense):**
   - `idx_offers_one_accepted_per_order` partial unique index makes two `ACCEPTED` offers for one order **mathematically impossible**.
   - `CHECK (active_order_count <= capacity)` makes exceeding rider capacity **impossible** even if application code had a bug.

### B. What happens when a rider accepts after the 30-second timeout?
```mermaid
sequenceDiagram
  participant Worker as Dispatch Worker
  participant DB as PostgreSQL
  participant R1 as Rider 1 (Slow)
  participant R2 as Rider 2 (Next Nearest)

  Worker->>DB: Create Offer #1 for R1 (expires_at = NOW + 30s)
  Worker->>DB: Enqueue EXPIRE_OFFER job (run_at = expires_at)
  Note over R1: 31 seconds pass...
  R1->>DB: POST /offers/:id/accept
  DB-->>DB: Lock order -> offer -> rider
  DB-->>DB: Check (expires_at <= NOW()) == TRUE!
  DB->>DB: Mark Offer #1 EXPIRED + Enqueue DISPATCH_ORDER (COMMITTED!)
  DB-->>R1: 410 Gone (OFFER_EXPIRED)
  Worker->>DB: Claim DISPATCH_ORDER job (excluding R1)
  Worker->>DB: Create Offer #2 for R2 (nearest remaining online rider)
  R2->>DB: POST /offers/:id/accept
  DB-->>R2: 200 OK (assigned!)
```

Two important details make this airtight:
- Even if the background `EXPIRE_OFFER` sweep hasn't fired yet at `t = 30.2s`, `acceptOffer()` checks PostgreSQL's `expires_at <= NOW()` directly.
- When it detects expiry, it **commits** the `EXPIRED` status and next `DISPATCH_ORDER` job instead of rolling them back, then returns `410 OFFER_EXPIRED` and wakes the worker immediately.

### C. How high-frequency location writes (5s pings) scale
- At **50,000 orders/day** (~2,000 active riders pinging every 5s = **~400 writes/sec**):
  - **Primary path (Redis enabled):** `GEOADD riders:geo` updates an in-memory sorted set in `O(log N)` (< 1ms). Each ping also refreshes a lightweight `rider:seen:<id>` key with `EX 60` so offline detection requires zero table scans.
  - **Nearest-rider lookup:** `GEOSEARCH ... BYRADIUS ... ASC COUNT 100` finds candidates in sub-millisecond time; only the small candidate list is hydrated against PostgreSQL for authoritative capacity/lock state.
  - **Fallback path (no Redis):** PostgreSQL B-tree index on `(lat, lng)` runs a fast bounding-box pre-filter (`BETWEEN minLat AND maxLat`) before exact Haversine distance sorting.
  - **Next-step scale-out (if growing to 50k+ riders):** Buffer GPS pings in Redis and batch-flush dirty positions to PostgreSQL every 5–15 seconds via a background flusher (write-behind), reducing DB write QPS by 5–10x while keeping live tracking and dispatch 100% real-time.

---

## 5. Payment Webhook Security

- `express.raw({ type: 'application/json' })` is mounted specifically on `POST /api/payments/webhook` **before** `express.json()` so HMAC-SHA256 is computed against the exact raw wire bytes.
- Signature format verified: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
- Uses `crypto.timingSafeEqual` to prevent timing attacks and rejects timestamps outside `±300s` (replay protection).
- Duplicate event IDs hit `INSERT INTO webhook_events ... ON CONFLICT (event_id) DO NOTHING`, returning `200 OK` (`duplicate: true`) with zero repeated side effects.

---

## 6. AI Support Grounding Strategy

- `POST /api/support/ask` strictly isolates factual lookups behind 4 read-only tool functions:
  - `get_order_status(order_id)`
  - `get_rider_eta(order_id)`
  - `get_dispatch_history(order_id)`
  - `classify_delay_reason(order_id)`
- Tool calls ALWAYS force the caller's authorized `order_id` (preventing prompt injection / cross-order data leakage).
- If `LLM_API_KEY` is set, the LLM executes a real function-calling loop over these tools at low temperature (`0.1`), and a response guardrail ensures the answer cites the true DB status — otherwise it falls back to the deterministic grounded formatter.

---

## 7. Key Trade-offs

| Decision | Chosen Approach | Trade-off |
|---|---|---|
| **Queue** | Transactional outbox in PostgreSQL (`FOR UPDATE SKIP LOCKED`) | Slightly higher DB polling vs Redis Streams/BullMQ, but **zero lost dispatch jobs** and zero dual-write bugs between HTTP commit and queue enqueue. |
| **Realtime** | SSE + Redis Pub/Sub | Simpler than WebSockets, auto-reconnects natively in browsers, works cleanly through HTTP/2 & Render proxies; ideal because live tracking is server-to-client push. |
| **Geo** | Redis GEO + PostgreSQL fallback | Best of both worlds: blazing fast with Redis, still fully functional on single-DB deployments. |
| **Embedded Dev DB** | PGlite when `DATABASE_URL` is blank | Zero local setup and real Postgres 16 SQL semantics in tests, while production uses pooled PostgreSQL (`pg`). |
| **Batching & Surge** | Lightweight heuristic scoring | Predictable, explainable, fast (`< 5ms`) compared to NP-hard VRP solvers; handles capacity=2 cleanly. |
