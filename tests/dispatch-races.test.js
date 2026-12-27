import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';

process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.ENABLE_EVAL_HOOKS = 'true';
process.env.ENABLE_BATCHING = 'true';
process.env.ENABLE_SURGE = 'true';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.DISPATCH_POLL_MS = '50';

import { initDb, closeDb, query } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { startDispatchWorker, stopDispatchWorker, runWorkerTick } from '../src/workers/dispatchWorker.js';
import { signWebhookPayload } from '../src/utils/hmac.js';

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
  return { status: res.status, json };
}

async function createReadyOrder({ cust, rest, key, total = 200, dropoff }) {
  const order = (
    await req('/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': key },
      body: { restaurant_id: rest.id, total, dropoff },
    })
  ).json;

  const rawBody = JSON.stringify({
    id: `evt_race_${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: total },
  });
  const sig = signWebhookPayload('whsec_aiopen_r2_test', rawBody);
  await req('/api/payments/webhook', {
    method: 'POST',
    body: rawBody,
    headers: { 'X-Signature': sig },
  });

  await req(`/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
  await req(`/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });
  return order;
}

describe('G1: Dispatch Race Conditions, Timeouts & Bonus Features', () => {
  before(async () => {
    await initDb();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    startDispatchWorker();
  });

  after(async () => {
    stopDispatchWorker();
    await new Promise((resolve) => server.close(resolve));
    await closeDb();
  });

  it('20 parallel accepts on the same offer produce EXACTLY 1 winner (zero double assignment)', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 21.1, lng: 79.1 }, rider_capacity: 2 },
      })
    ).json;
    const rider = actors.riders[0];
    const order = await createReadyOrder({
      cust: actors.customers[0],
      rest: actors.restaurants[0],
      key: 'race-20-parallel',
    });

    await runWorkerTick();
    const offers = (await req(`/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    const offer = offers.find((o) => o.order_id === order.id);
    assert.ok(offer);

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: rider.token,
        })
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    assert.equal(successes.length, 1, 'Exactly one accept must succeed');
    assert.equal(conflicts.length, 19, 'Remaining 19 concurrent accepts must return 409');

    const dbRider = await query('SELECT active_order_count FROM riders WHERE id = $1', [rider.id]);
    assert.equal(dbRider.rows[0].active_order_count, 1);
  });

  it('late accept AFTER 30s timeout returns 410 OFFER_EXPIRED and moves order to next rider', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 21.2, lng: 79.2 }, rider_capacity: 2 },
      })
    ).json;
    const [r1, r2] = actors.riders;

    // Position r1 closest and r2 slightly further
    await req(`/api/riders/${r1.id}/location`, { method: 'POST', token: r1.token, body: { lat: 21.2, lng: 79.2 } });
    await req(`/api/riders/${r2.id}/location`, { method: 'POST', token: r2.token, body: { lat: 21.205, lng: 79.205 } });

    const order = await createReadyOrder({
      cust: actors.customers[0],
      rest: actors.restaurants[0],
      key: 'race-late-accept',
    });

    await runWorkerTick();
    const r1Offers = (await req(`/api/riders/${r1.id}/offers`, { token: r1.token })).json.offers;
    const firstOffer = r1Offers.find((o) => o.order_id === order.id);
    assert.ok(firstOffer, 'Closest rider should get the first offer');

    // Simulate the 30-second offer timeout expiring in the DB right before rider 1 tries to accept
    await query(
      `UPDATE dispatch_offers SET expires_at = NOW() - INTERVAL '2 seconds' WHERE id = $1`,
      [firstOffer.offer_id]
    );

    const lateAccept = await req(`/api/riders/${r1.id}/offers/${firstOffer.offer_id}/accept`, {
      method: 'POST',
      token: r1.token,
    });
    assert.equal(lateAccept.status, 410);
    assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

    // Worker should immediately offer the order to rider 2!
    await runWorkerTick();
    const r2Offers = (await req(`/api/riders/${r2.id}/offers`, { token: r2.token })).json.offers;
    const secondOffer = r2Offers.find((o) => o.order_id === order.id);
    assert.ok(secondOffer, 'Second nearest rider must receive the re-dispatched offer');

    const r2Accept = await req(`/api/riders/${r2.id}/offers/${secondOffer.offer_id}/accept`, {
      method: 'POST',
      token: r2.token,
    });
    assert.equal(r2Accept.status, 200);
    assert.equal(r2Accept.json.rider_id, r2.id);
  });

  it('Bonus batching + capacity enforcement: rider with capacity=2 takes 2 nearby orders, never 3', async () => {
    const actors = (
      await req('/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 21.3, lng: 79.3 }, rider_capacity: 2 },
      })
    ).json;
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    // Two orders on virtually the same route -> compatible batch!
    const order1 = await createReadyOrder({
      cust,
      rest,
      key: 'batch-1',
      dropoff: { lat: 21.31, lng: 79.31 },
    });
    await runWorkerTick();
    const offer1 = (await req(`/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers.find(
      (o) => o.order_id === order1.id
    );
    assert.ok(offer1);
    const acc1 = await req(`/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    assert.equal(acc1.status, 200);
    assert.equal(acc1.json.rider_active_orders, 1);

    const order2 = await createReadyOrder({
      cust,
      rest,
      key: 'batch-2',
      dropoff: { lat: 21.312, lng: 79.312 },
    });
    await runWorkerTick();
    const offer2 = (await req(`/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers.find(
      (o) => o.order_id === order2.id
    );
    assert.ok(offer2);
    assert.equal(offer2.is_batch_offer, true, 'Second compatible order should be flagged as batched');
    const acc2 = await req(`/api/riders/${rider.id}/offers/${offer2.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    assert.equal(acc2.status, 200);
    assert.equal(acc2.json.is_batched, true);
    assert.equal(acc2.json.rider_active_orders, 2);

    // Order 3 MUST NOT be offered to this full rider (active_order_count === capacity === 2)
    const order3 = await createReadyOrder({
      cust,
      rest,
      key: 'batch-3',
      dropoff: { lat: 21.311, lng: 79.311 },
    });
    await runWorkerTick();
    const offers3 = (await req(`/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    assert.ok(!offers3.some((o) => o.order_id === order3.id), 'Rider at capacity=2 must never receive a 3rd offer');
  });

  it('Bonus surge-aware metrics endpoint computes demand/supply ratio', async () => {
    const adminReg = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'ops-surge@test.dev', password: 'password123', name: 'Ops', role: 'admin' },
    });
    const surgeRes = await req('/api/ops/surge', { token: adminReg.json.token });
    assert.equal(surgeRes.status, 200);
    assert.equal(surgeRes.json.enabled, true);
    assert.ok(typeof surgeRes.json.surge_multiplier === 'number');
    assert.ok(surgeRes.json.dispatch_radius_km >= 5);
  });
});
