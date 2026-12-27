-- Tomato Live PostgreSQL Schema
-- Designed for strong transactional guarantees against double-assignment and over-capacity.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  avg_prep_minutes INT NOT NULL DEFAULT 15,
  is_open BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity INT NOT NULL DEFAULT 2 CHECK (capacity >= 1 AND capacity <= 10),
  active_order_count INT NOT NULL DEFAULT 0 CHECK (active_order_count >= 0 AND active_order_count <= capacity),
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id TEXT PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  heading DOUBLE PRECISION,
  speed_kmh DOUBLE PRECISION,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rider_locations_coords ON rider_locations (lat, lng);
CREATE INDEX IF NOT EXISTS idx_riders_online_seen ON riders (is_online, last_seen_at);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  rider_id TEXT REFERENCES riders(id),
  status TEXT NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED', 'REFUNDED')),
  dispatch_status TEXT NOT NULL DEFAULT 'UNASSIGNED'
    CHECK (dispatch_status IN ('UNASSIGNED', 'QUEUED', 'OFFERED', 'ASSIGNED', 'EXHAUSTED')),
  idempotency_key TEXT,
  request_hash TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  total NUMERIC(12, 2) NOT NULL CHECK (total >= 0),
  pickup_lat DOUBLE PRECISION NOT NULL,
  pickup_lng DOUBLE PRECISION NOT NULL,
  dropoff_lat DOUBLE PRECISION NOT NULL,
  dropoff_lng DOUBLE PRECISION NOT NULL,
  delivery_address TEXT,
  surge_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.00,
  is_batched BOOLEAN NOT NULL DEFAULT FALSE,
  version INT NOT NULL DEFAULT 1,
  cancellation_reason TEXT,
  placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  assigned_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_customer_idempotency
  ON orders (customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_rider_active ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX IF NOT EXISTS idx_orders_dispatch_status ON orders (dispatch_status, status);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED')),
  attempt_number INT NOT NULL DEFAULT 1,
  distance_km DOUBLE PRECISION NOT NULL DEFAULT 0,
  score DOUBLE PRECISION NOT NULL DEFAULT 0,
  is_batch_offer BOOLEAN NOT NULL DEFAULT FALSE,
  offered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ
);

-- Hard database guarantees:
-- 1. At most ONE active PENDING offer per order at any instant.
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_pending_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'PENDING';

-- 2. At most ONE ACCEPTED offer per order — impossible to double-assign!
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_accepted_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'ACCEPTED';

-- 3. Prevent spamming the exact same rider with the same order repeatedly.
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_order_rider_unique
  ON dispatch_offers (order_id, rider_id);

CREATE INDEX IF NOT EXISTS idx_offers_rider_pending
  ON dispatch_offers (rider_id, expires_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_offers_pending_expiry
  ON dispatch_offers (expires_at)
  WHERE status = 'PENDING';

-- Durable async dispatch queue (transactional outbox pattern)
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL CHECK (job_type IN ('DISPATCH_ORDER', 'EXPIRE_OFFER')),
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  offer_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED')),
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_ready
  ON dispatch_jobs (status, run_at)
  WHERE status = 'PENDING';

-- Audit trail for every state transition, dispatch, and payment event
CREATE TABLE IF NOT EXISTS order_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  from_status TEXT,
  to_status TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, created_at);

-- Idempotent payment webhook ledger
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  order_id TEXT,
  amount NUMERIC(12, 2),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'PROCESSED',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
