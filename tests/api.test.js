import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';

process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.ENABLE_EVAL_HOOKS = 'true';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.DISPATCH_POLL_MS = '50';

import { initDb, closeDb, query } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { startDispatchWorker, stopDispatchWorker, runWorkerTick } from '../src/workers/dispatchWorker.js';
import { signWebhookPayload } from '../src/utils/hmac.js';
import { resetRealtimeState } from '../src/services/realtimeService.js';

let server;
let baseUrl;

async function req(path, { method = 'GET', token, body, headers = {} } = {}) {
  const rawBody = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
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
  return { status: res.status, headers: res.headers, json };
}

async function signAndSendWebhook(payloadObj, { secret = 'whsec_aiopen_r2_test', timestampSec } = {}) {
  const rawBody = JSON.stringify(payloadObj);
  const sig = signWebhookPayload(secret, rawBody, timestampSec);
  return req('/api/payments/webhook', {
    method: 'POST',
    body: rawBody,
    headers: { 'X-Signature': sig },
  });
}

describe('Tomato Live API — Core Requirements (M1–M7) & Docs', () => {
  before(async () => {
    await initDb();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    startDispatchWorker();
  });

  after(async () => {
    stopDispatchWorker();
    resetRealtimeState();
    await new Promise((resolve) => server.close(resolve));
    await closeDb();
  });

  it('serves health, OpenAPI JSON, and Swagger UI at /docs', async () => {
    const health = await req('/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');

    const openapi = await req('/openapi.json');
    assert.equal(openapi.status, 200);
    assert.equal(openapi.json.openapi, '3.0.3');
    assert.ok(openapi.json.paths['/api/orders']);
    assert.ok(openapi.json.paths['/api/eval/actors']);
    assert.ok(openapi.json.paths['/api/payments/webhook']);

    const docsRes = await fetch(`${baseUrl}/docs/`);
    assert.equal(docsRes.status, 200);
    const html = await docsRes.text();
    assert.match(html, /swagger/i);
  });

  it('M1: enforces JWT auth, roles, validation, and consistent error format', async () => {
    const noAuth = await req('/api/orders');
    assert.equal(noAuth.status, 401);
    assert.ok(noAuth.json.error.code);
    assert.ok(noAuth.json.error.message);

    const badLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: 'not-an-email', password: '' },
    });
    assert.equal(badLogin.status, 400);
    assert.equal(badLogin.json.error.code, 'VALIDATION_ERROR');

    const regCust = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'cust1@test.dev', password: 'password123', name: 'Cust One', role: 'customer' },
    });
    assert.equal(regCust.status, 201);
    assert.ok(regCust.json.token);

    // Customer cannot access admin ops endpoint
    const forbidden = await req('/api/ops/delays', { token: regCust.json.token });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.error.code, 'FORBIDDEN');
  });

  it('Eval hook POST /api/eval/actors returns exact schema', async () => {
    const res = await req('/api/eval/actors', {
      method: 'POST',
      body: {
        riders: 3,
        restaurants: 1,
        customers: 1,
        near: { lat: 22.7196, lng: 75.8577 },
        rider_capacity: 2,
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.riders.length, 3);
    assert.equal(res.json.restaurants.length, 1);
    assert.equal(res.json.customers.length, 1);
    for (const r of res.json.riders) {
      assert.ok(r.id);
      assert.ok(r.token);
      assert.equal(r.capacity, 2);
    }
  });

  it('M2 + M6: idempotent order creation, payment gate, forged/replayed webhook rejection, and state machine', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 22.72, lng: 75.86 },
          rider_capacity: 2,
        },
      })
    ).json;

    const cust = actors.customers[0];
    const rest = actors.restaurants[0];
    const rider = actors.riders[0];

    // Missing Idempotency-Key rejected
    const missingKey = await req('/api/orders', {
      method: 'POST',
      token: cust.token,
      body: { restaurant_id: rest.id, items: [{ name: 'Dosa', qty: 2, price: 120 }] },
    });
    assert.equal(missingKey.status, 400);

    // Create order idempotently (even under parallel duplicate calls!)
    const key = 'idem-order-key-001';
    const payload = {
      restaurant_id: rest.id,
      items: [{ name: 'Masala Dosa', qty: 2, price: 120 }],
      dropoff: { lat: 22.73, lng: 75.87 },
    };
    const [o1, o2] = await Promise.all([
      req('/api/orders', { method: 'POST', token: cust.token, headers: { 'Idempotency-Key': key }, body: payload }),
      req('/api/orders', { method: 'POST', token: cust.token, headers: { 'Idempotency-Key': key }, body: payload }),
    ]);
    assert.ok([200, 201].includes(o1.status));
    assert.ok([200, 201].includes(o2.status));
    assert.equal(o1.json.id, o2.json.id);
    assert.equal(o1.json.status, 'PLACED');
    assert.equal(o1.json.total, 240);

    // Same key with DIFFERENT payload -> 409 conflict
    const reusedKey = await req('/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': key },
      body: { restaurant_id: rest.id, total: 999 },
    });
    assert.equal(reusedKey.status, 409);
    assert.equal(reusedKey.json.error.code, 'IDEMPOTENCY_KEY_REUSED');

    const orderId = o1.json.id;

    // Cannot accept before payment succeeds!
    const unpaidAccept = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(unpaidAccept.status, 409);
    assert.equal(unpaidAccept.json.error.code, 'PAYMENT_REQUIRED');

    // Illegal jump PLACED -> DELIVERED rejected
    const illegalJump = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(illegalJump.status, 409);
    assert.equal(illegalJump.json.error.code, 'INVALID_TRANSITION');

    // Forged webhook signature rejected
    const forged = await signAndSendWebhook(
      { id: 'evt_forged_1', type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } },
      { secret: 'wrong-secret' }
    );
    assert.equal(forged.status, 401);

    // Stale/replayed timestamp (>5 min old) rejected
    const stale = await signAndSendWebhook(
      { id: 'evt_stale_1', type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } },
      { timestampSec: Math.floor(Date.now() / 1000) - 600 }
    );
    assert.equal(stale.status, 401);

    // Valid signed webhook succeeds
    const validEvt = { id: `evt_ok_${orderId}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } };
    const paid = await signAndSendWebhook(validEvt);
    assert.equal(paid.status, 200);
    assert.equal(paid.json.payment_status, 'PAID');
    assert.equal(paid.json.duplicate, false);

    // Duplicate event id is processed idempotently
    const dup = await signAndSendWebhook(validEvt);
    assert.equal(dup.status, 200);
    assert.equal(dup.json.duplicate, true);

    // Now restaurant can ACCEPT -> READY
    const accepted = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.status, 'ACCEPTED');

    const ready = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });
    assert.equal(ready.status, 200);
    assert.equal(ready.json.status, 'READY');
    assert.equal(ready.json.dispatch_queued, true);

    // Worker dispatches offer asynchronously
    await runWorkerTick();
    const offersRes = await req(`/api/riders/${rider.id}/offers`, { token: rider.token });
    assert.equal(offersRes.status, 200);
    const matchingOffer = offersRes.json.offers.find((o) => o.order_id === orderId);
    assert.ok(matchingOffer, 'Expected rider to receive a pending offer for the READY order');

    // Accept offer
    const acceptOffer = await req(`/api/riders/${rider.id}/offers/${matchingOffer.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    assert.equal(acceptOffer.status, 200);
    assert.equal(acceptOffer.json.assigned, true);

    // Rider completes PICKED_UP -> DELIVERED
    const picked = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(picked.status, 200);
    assert.equal(picked.json.status, 'PICKED_UP');

    const delivered = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.json.status, 'DELIVERED');

    // Cannot cancel DELIVERED order
    const cancelDone = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: cust.token,
      body: { status: 'CANCELLED' },
    });
    assert.equal(cancelDone.status, 409);
  });

  it('M3: rider location pings, nearest-rider queries, and 60s offline detection', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: { riders: 2, restaurants: 1, customers: 0, near: { lat: 23.0, lng: 76.0 }, rider_capacity: 2 },
      })
    ).json;

    const [rClose, rSilent] = actors.riders;
    const rest = actors.restaurants[0];

    await req(`/api/riders/${rClose.id}/location`, {
      method: 'POST',
      token: rClose.token,
      body: { lat: 23.001, lng: 76.001, speed_kmh: 28 },
    });

    // Simulate rSilent being silent for 75 seconds
    await query(
      `UPDATE riders SET last_seen_at = NOW() - INTERVAL '75 seconds' WHERE id = $1`,
      [rSilent.id]
    );

    const nearby = await req('/api/riders/nearby?lat=23.0&lng=76.0&radius_km=5', { token: rest.token });
    assert.equal(nearby.status, 200);
    const ids = nearby.json.riders.map((r) => r.rider_id);
    assert.ok(ids.includes(rClose.id));
    assert.ok(!ids.includes(rSilent.id), 'Rider silent >60s must be excluded as offline');
  });

  it('M5: SSE live tracking streams snapshot and live rider location + updated ETA', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 22.5, lng: 75.5 }, rider_capacity: 2 },
      })
    ).json;
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const order = (
      await req('/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': 'sse-test-order-1' },
        body: { restaurant_id: rest.id, total: 199, dropoff: { lat: 22.52, lng: 75.52 } },
      })
    ).json;

    await signAndSendWebhook({
      id: `evt_sse_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 199 },
    });
    await req(`/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
    await req(`/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });
    await runWorkerTick();

    const offers = (await req(`/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    const offer = offers.find((o) => o.order_id === order.id);
    assert.ok(offer);
    await req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: 'POST', token: rider.token });

    // Open SSE stream using ?token= (just like browser EventSource)
    const sseChunks = [];
    const controller = new AbortController();
    const ssePromise = fetch(`${baseUrl}/api/orders/${order.id}/track?token=${cust.token}`, {
      signal: controller.signal,
    }).then(async (res) => {
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
        if (sseChunks.join('').includes('event: location')) {
          controller.abort();
          break;
        }
      }
    }).catch(() => {});

    // Give stream a moment to attach, then send a rider GPS ping
    await new Promise((r) => setTimeout(r, 100));
    await req(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 22.505, lng: 75.505, speed_kmh: 30 },
    });

    await Promise.race([ssePromise, new Promise((r) => setTimeout(r, 2000))]);
    controller.abort();

    const streamText = sseChunks.join('');
    assert.match(streamText, /event: snapshot/);
    assert.match(streamText, /event: location/);
    assert.match(streamText, /eta_minutes/);
  });

  it('M7: AI support answers grounded from real order data & classifies delays', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: { riders: 0, restaurants: 1, customers: 1, near: { lat: 22.71, lng: 75.85 }, rider_capacity: 2 },
      })
    ).json;
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const order = (
      await req('/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': 'support-test-1' },
        body: { restaurant_id: rest.id, total: 300 },
      })
    ).json;

    const supportRes = await req('/api/support/ask', {
      method: 'POST',
      token: cust.token,
      body: { order_id: order.id, question: 'Where is my order and why is it late?' },
    });
    assert.equal(supportRes.status, 200);
    assert.equal(supportRes.json.grounded, true);
    assert.equal(supportRes.json.status, 'PLACED');
    assert.equal(supportRes.json.delay_classification.code, 'PAYMENT_PENDING');
    assert.match(supportRes.json.answer, /PLACED/);
    assert.ok(supportRes.json.tool_calls.some((t) => t.tool === 'get_order_status'));
    assert.ok(supportRes.json.tool_calls.some((t) => t.tool === 'classify_delay_reason'));
  });
});
