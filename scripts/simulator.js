/**
 * G2 Load & Concurrency Simulator for Tomato Live.
 *
 * Spawns N moving riders (default: 100) and M concurrent orders (default: 200; pass --orders 300 to mirror eval).
 * Verifies:
 *   1. ZERO double-assigned orders
 *   2. ZERO riders exceeding capacity
 *   3. Dispatch latency p50 / p95 / max
 *   4. Payment webhooks signed with X-Signature HMAC-SHA256
 *
 * Usage:
 *   node scripts/simulator.js
 *   node scripts/simulator.js --url https://your-live-url.onrender.com --riders 100 --orders 300 --duration 60
 */
import crypto from 'crypto';
import { signWebhookPayload } from '../src/utils/hmac.js';

function parseArgs() {
  const args = process.argv.slice(2);
  const config = {
    url: process.env.SIM_BASE_URL || 'http://localhost:3000',
    riders: 100,
    orders: 200,
    restaurants: 10,
    customers: 50,
    capacity: 2,
    durationSec: 60,
    webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  };

  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    const val = args[i + 1];
    if (key === '--url' && val) config.url = val.replace(/\/$/, '');
    if (key === '--riders' && val) config.riders = Number(val);
    if (key === '--orders' && val) config.orders = Number(val);
    if (key === '--restaurants' && val) config.restaurants = Number(val);
    if (key === '--customers' && val) config.customers = Number(val);
    if (key === '--capacity' && val) config.capacity = Number(val);
    if (key === '--duration' && val) config.durationSec = Number(val);
    if (key === '--secret' && val) config.webhookSecret = val;
  }
  return config;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function api(baseUrl, path, { method = 'GET', token, body, headers = {} } = {}) {
  const rawBody = body !== undefined ? JSON.stringify(body) : undefined;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody,
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json };
}

async function main() {
  const cfg = parseArgs();
  console.log(`\n🍅 Tomato Live Simulator`);
  console.log(`   Target:      ${cfg.url}`);
  console.log(`   Riders:      ${cfg.riders} (capacity ${cfg.capacity})`);
  console.log(`   Orders:      ${cfg.orders}`);
  console.log(`   Restaurants: ${cfg.restaurants}`);
  console.log(`   Duration:    ~${cfg.durationSec}s\n`);

  const baseLat = 22.7196;
  const baseLng = 75.8577;

  // 1. Seed actors via eval test hook
  console.log('1) Creating actors via POST /api/eval/actors ...');
  const actorsRes = await api(cfg.url, '/api/eval/actors', {
    method: 'POST',
    body: {
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: baseLat, lng: baseLng },
      rider_capacity: cfg.capacity,
    },
  });

  if (!actorsRes.ok) {
    throw new Error(`Failed creating actors (${actorsRes.status}): ${JSON.stringify(actorsRes.json)}`);
  }

  const { riders, restaurants, customers } = actorsRes.json;
  console.log(`   ✓ Created ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  // Track simulation invariants
  const riderCoords = new Map();
  riders.forEach((r, idx) => {
    riderCoords.set(r.id, {
      lat: baseLat + ((idx % 10) - 5) * 0.002,
      lng: baseLng + ((Math.floor(idx / 10) % 10) - 5) * 0.002,
    });
  });

  const stats = {
    ordersCreated: 0,
    paymentsSucceeded: 0,
    ordersReady: 0,
    offersAccepted: 0,
    acceptConflicts: 0,
    doubleAssignments: 0,
    capacityViolations: 0,
    delivered: 0,
    locationPings: 0,
    dispatchLatenciesMs: [],
    errors: 0,
  };

  const orderAssignedRider = new Map(); // orderId -> riderId
  const riderActiveOrders = new Map();  // riderId -> Set<orderId>
  const orderReadyAt = new Map();       // orderId -> timestamp ms
  const orderMeta = new Map();          // orderId -> { restaurant, customer }

  let stopLoops = false;

  // 2. Background moving rider loop (pings every 5s in batches)
  const pingLoop = (async () => {
    while (!stopLoops) {
      const chunks = 10;
      const batchSize = Math.ceil(riders.length / chunks);
      for (let i = 0; i < riders.length && !stopLoops; i += batchSize) {
        const batch = riders.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (r) => {
            const c = riderCoords.get(r.id);
            c.lat += (Math.random() - 0.5) * 0.0004;
            c.lng += (Math.random() - 0.5) * 0.0004;
            const res = await api(cfg.url, `/api/riders/${r.id}/location`, {
              method: 'POST',
              token: r.token,
              body: { lat: c.lat, lng: c.lng, speed_kmh: 22 + Math.random() * 12 },
            });
            if (res.ok) stats.locationPings += 1;
          })
        );
        await sleep(500);
      }
    }
  })();

  // 3. Background rider offer polling & acceptance + delivery completion loop
  const riderAcceptLoop = (async () => {
    while (!stopLoops) {
      const batchSize = 20;
      for (let i = 0; i < riders.length && !stopLoops; i += batchSize) {
        const batch = riders.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (r) => {
            const offersRes = await api(cfg.url, `/api/riders/${r.id}/offers`, { token: r.token });
            if (!offersRes.ok) return;

            for (const offer of offersRes.json.offers || []) {
              const acceptRes = await api(cfg.url, `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
                method: 'POST',
                token: r.token,
              });

              if (acceptRes.ok) {
                stats.offersAccepted += 1;
                const readyTs = orderReadyAt.get(offer.order_id);
                if (readyTs) stats.dispatchLatenciesMs.push(Date.now() - readyTs);

                // Invariant 1: No order assigned to two riders
                const existingRider = orderAssignedRider.get(offer.order_id);
                if (existingRider && existingRider !== r.id) {
                  stats.doubleAssignments += 1;
                }
                orderAssignedRider.set(offer.order_id, r.id);

                // Invariant 2: No rider exceeds capacity
                if (!riderActiveOrders.has(r.id)) riderActiveOrders.set(r.id, new Set());
                riderActiveOrders.get(r.id).add(offer.order_id);
                if (riderActiveOrders.get(r.id).size > r.capacity) {
                  stats.capacityViolations += 1;
                }

                // Quickly progress order PICKED_UP -> DELIVERED so slots recycle under high load
                setTimeout(async () => {
                  await api(cfg.url, `/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'PICKED_UP' },
                  });
                  await sleep(300 + Math.random() * 400);
                  const delRes = await api(cfg.url, `/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'DELIVERED' },
                  });
                  if (delRes.ok) {
                    stats.delivered += 1;
                    riderActiveOrders.get(r.id)?.delete(offer.order_id);
                  }
                }, 200 + Math.random() * 300);
              } else if (acceptRes.status === 409 || acceptRes.status === 410) {
                stats.acceptConflicts += 1;
              }
            }
          })
        );
        await sleep(120);
      }
    }
  })();

  // 4. Spawn orders spread evenly across simulation window
  console.log(`2) Creating, paying, and marking READY ${cfg.orders} orders...`);
  const concurrency = 10;
  let nextIdx = 0;

  async function spawnOrder(idx) {
    const rest = restaurants[idx % restaurants.length];
    const cust = customers[idx % customers.length];
    const total = 150 + (idx % 10) * 35;

    const createRes = await api(cfg.url, '/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': `sim-${Date.now()}-${idx}-${crypto.randomUUID().slice(0, 6)}` },
      body: {
        restaurant_id: rest.id,
        items: [{ name: 'Biryani Combo', qty: 1, price: total }],
        dropoff: {
          lat: baseLat + (Math.random() - 0.5) * 0.025,
          lng: baseLng + (Math.random() - 0.5) * 0.025,
        },
      },
    });

    if (!createRes.ok) {
      stats.errors += 1;
      return;
    }
    stats.ordersCreated += 1;
    const order = createRes.json;
    orderMeta.set(order.id, { rest, cust });

    // Sign payment webhook with exact raw body
    const webhookBody = JSON.stringify({
      id: `evt_sim_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const sig = signWebhookPayload(cfg.webhookSecret, webhookBody);
    const payRes = await fetch(`${cfg.url}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
      body: webhookBody,
    });
    if (payRes.ok) stats.paymentsSucceeded += 1;

    await api(cfg.url, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });

    const readyRes = await api(cfg.url, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });
    if (readyRes.ok) {
      stats.ordersReady += 1;
      orderReadyAt.set(order.id, Date.now());
    }
  }

  const startedAt = Date.now();
  const orderWorkers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= cfg.orders) break;
      await spawnOrder(idx);
      const targetSpacingMs = Math.max(0, ((cfg.durationSec * 1000) / cfg.orders) * 0.45);
      if (targetSpacingMs > 0) await sleep(targetSpacingMs);
    }
  });

  await Promise.all(orderWorkers);
  console.log(`   ✓ All ${stats.ordersReady}/${cfg.orders} orders marked READY in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

  // Wait up to 20s for remaining offers to be accepted & delivered
  console.log('3) Draining active offers and deliveries...');
  const drainDeadline = Date.now() + 20_000;
  while (Date.now() < drainDeadline && stats.delivered < stats.ordersReady) {
    await sleep(500);
  }

  stopLoops = true;
  await Promise.allSettled([pingLoop, riderAcceptLoop]);

  const p50 = percentile(stats.dispatchLatenciesMs, 50);
  const p95 = percentile(stats.dispatchLatenciesMs, 95);
  const max = percentile(stats.dispatchLatenciesMs, 100);

  console.log('\n📊 Simulator Report');
  console.log('────────────────────────────────────────');
  console.log(`Orders Created:       ${stats.ordersCreated}/${cfg.orders}`);
  console.log(`Payments Succeeded:   ${stats.paymentsSucceeded}`);
  console.log(`Orders Marked READY:  ${stats.ordersReady}`);
  console.log(`Offers Accepted:      ${stats.offersAccepted}`);
  console.log(`Orders Delivered:     ${stats.delivered}`);
  console.log(`Location Pings Sent:  ${stats.locationPings}`);
  console.log(`Dispatch Latency p50: ${p50} ms`);
  console.log(`Dispatch Latency p95: ${p95} ms`);
  console.log(`Dispatch Latency max: ${max} ms`);
  console.log(`Double Assignments:   ${stats.doubleAssignments}  ${stats.doubleAssignments === 0 ? '✅' : '❌'}`);
  console.log(`Capacity Violations:  ${stats.capacityViolations}  ${stats.capacityViolations === 0 ? '✅' : '❌'}`);
  console.log(`Errors:               ${stats.errors}`);
  console.log('────────────────────────────────────────\n');

  if (stats.doubleAssignments > 0 || stats.capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
