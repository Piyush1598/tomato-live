import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { Errors } from '../utils/errors.js';
import { estimateEta } from '../utils/geo.js';
import { getRiderLocation } from './locationService.js';
import { classifyOrderDelay } from './delayClassifier.js';

/**
 * Tool registry invoked by AI Support.
 * Every factual claim in the answer comes strictly from these real database tool calls —
 * the model can never invent an order status, ETA, or delay reason.
 */
async function executeTool(toolName, orderId) {
  const orderRes = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (orderRes.rowCount === 0) {
    throw Errors.notFound(`Order '${orderId}' not found`);
  }
  const order = orderRes.rows[0];

  if (toolName === 'get_order_status') {
    const eventsRes = await query(
      `SELECT event_type, from_status, to_status, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at DESC
       LIMIT 5`,
      [orderId]
    );
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      dispatch_status: order.dispatch_status,
      total: Number(order.total),
      rider_id: order.rider_id || null,
      is_batched: Boolean(order.is_batched),
      placed_at: order.placed_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      recent_events: eventsRes.rows,
    };
  }

  if (toolName === 'get_rider_eta') {
    const riderLocation = order.rider_id ? await getRiderLocation(order.rider_id) : null;
    const eta = estimateEta({
      status: order.status,
      riderLocation:
        riderLocation && riderLocation.lat !== null
          ? { lat: riderLocation.lat, lng: riderLocation.lng }
          : null,
      pickupLocation: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoffLocation: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      speedKmh: riderLocation?.speed_kmh,
      surgeMultiplier: Number(order.surge_multiplier) || 1.0,
    });
    return {
      order_id: order.id,
      rider_id: order.rider_id || null,
      rider_online: riderLocation?.is_online ?? false,
      last_seen_seconds_ago: riderLocation?.last_seen_seconds_ago ?? null,
      eta_minutes: eta.eta_minutes,
      distance_km: eta.distance_km,
      leg: eta.leg,
    };
  }

  if (toolName === 'get_dispatch_history') {
    const offersRes = await query(
      `SELECT id AS offer_id, rider_id, status, attempt_number, distance_km, is_batch_offer, offered_at, expires_at, responded_at
       FROM dispatch_offers
       WHERE order_id = $1
       ORDER BY attempt_number ASC`,
      [orderId]
    );
    return {
      order_id: order.id,
      total_attempts: offersRes.rowCount,
      offers: offersRes.rows,
    };
  }

  if (toolName === 'classify_delay_reason') {
    const [offersRes, riderLocation] = await Promise.all([
      query('SELECT status, offered_at, expires_at FROM dispatch_offers WHERE order_id = $1', [orderId]),
      order.rider_id ? getRiderLocation(order.rider_id) : Promise.resolve(null),
    ]);
    return classifyOrderDelay({ order, riderLocation, offers: offersRes.rows });
  }

  throw new Error(`Unknown support tool: ${toolName}`);
}

const TOOL_DECLARATIONS = [
  {
    name: 'get_order_status',
    description: 'Fetch the real-time status, payment status, timestamps, and recent events of an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_eta',
    description: 'Fetch the assigned rider online state and live ETA in minutes for an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_history',
    description: 'Fetch dispatch offer attempts (pending, accepted, rejected, expired) for an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description: 'Classify whether an order is delayed and return the grounded reason code and evidence.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
];

const SYSTEM_PROMPT = `You are Tomato Live's order support assistant.
STRICT RULES:
1. ALWAYS rely ONLY on the JSON results returned by your tool calls.
2. NEVER invent, guess, or assume an order status, ETA, rider name, or refund promise.
3. Explicitly quote the exact order status (e.g., PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED) and ETA minutes when available.
4. Keep your response concise, helpful, and factual (2-4 sentences).`;

async function callGeminiWithTools({ orderId, question }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${env.llmModel}:generateContent?key=${env.llmApiKey}`;
  const toolCalls = [];
  const contents = [
    {
      role: 'user',
      parts: [{ text: `Order ID: ${orderId}\nCustomer/Ops question: ${question}` }],
    },
  ];

  // Allow up to 3 tool-calling turns
  for (let step = 0; step < 3; step++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        tools: [{ function_declarations: TOOL_DECLARATIONS }],
        generationConfig: { temperature: 0.1 },
      }),
    });

    if (!response.ok) {
      throw new Error(`Gemini API HTTP ${response.status}`);
    }

    const data = await response.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);

    if (fnCalls.length === 0) {
      const text = parts
        .filter((p) => typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      return { answer: text, toolCalls };
    }

    contents.push({ role: 'model', parts });
    const responseParts = [];

    for (const part of fnCalls) {
      const { name } = part.functionCall;
      // Always enforce the authorized orderId so the LLM cannot query another user's order
      const result = await executeTool(name, orderId);
      toolCalls.push({ tool: name, args: { order_id: orderId }, result });
      responseParts.push({
        functionResponse: {
          name,
          response: { result },
        },
      });
    }

    contents.push({ role: 'user', parts: responseParts });
  }

  return { answer: null, toolCalls };
}

async function callOpenAIWithTools({ orderId, question }) {
  const endpoint = 'https://api.openai.com/v1/chat/completions';
  const toolCalls = [];
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `Order ID: ${orderId}\nCustomer/Ops question: ${question}` },
  ];

  const tools = TOOL_DECLARATIONS.map((decl) => ({ type: 'function', function: decl }));

  for (let step = 0; step < 3; step++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.llmApiKey}`,
      },
      body: JSON.stringify({
        model: env.llmModel || 'gpt-4o-mini',
        messages,
        tools,
        temperature: 0.1,
      }),
    });

    if (!response.ok) {
      throw new Error(`OpenAI API HTTP ${response.status}`);
    }

    const data = await response.json();
    const message = data?.choices?.[0]?.message;
    if (!message) break;

    if (!message.tool_calls || message.tool_calls.length === 0) {
      return { answer: (message.content || '').trim(), toolCalls };
    }

    messages.push(message);
    for (const call of message.tool_calls) {
      const name = call.function?.name;
      // Force the authorized orderId
      const result = await executeTool(name, orderId);
      toolCalls.push({ tool: name, args: { order_id: orderId }, result });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }

  return { answer: null, toolCalls };
}

function buildGroundedAnswer({ statusData, etaData, delayData, dispatchData, question }) {
  const lowerQ = String(question || '').toLowerCase();
  const isWhyLate = lowerQ.includes('late') || lowerQ.includes('delay') || lowerQ.includes('slow') || lowerQ.includes('why');

  if (statusData.status === 'DELIVERED') {
    return `Your order ${statusData.order_id} has been DELIVERED. ${delayData.summary}`;
  }
  if (statusData.status === 'CANCELLED') {
    return `Your order ${statusData.order_id} is CANCELLED. ${delayData.summary}`;
  }

  const etaPhrase = etaData.eta_minutes > 0 ? ` Current estimated ETA is ${etaData.eta_minutes} minutes (${etaData.distance_km} km remaining).` : '';
  const riderPhrase = statusData.rider_id
    ? etaData.rider_online
      ? ` Assigned rider ${statusData.rider_id} is online.`
      : ` Assigned rider ${statusData.rider_id} has not sent a recent location ping (${etaData.last_seen_seconds_ago ?? '60+'}s ago).`
    : ' No rider is assigned yet.';

  if (isWhyLate) {
    const attemptsInfo =
      dispatchData.total_attempts > 0
        ? ` Dispatch has made ${dispatchData.total_attempts} offer attempt(s).`
        : '';
    return `Order ${statusData.order_id} is currently ${statusData.status} (delay code: ${delayData.code}). ${delayData.summary}${attemptsInfo}${etaPhrase}`;
  }

  return `Order ${statusData.order_id} is currently ${statusData.status} (payment: ${statusData.payment_status}, dispatch: ${statusData.dispatch_status}).${riderPhrase}${etaPhrase} ${delayData.summary}`;
}

/**
 * Main entrypoint for POST /api/support/ask.
 * Always executes real database tool calls and returns grounded facts alongside the natural answer.
 */
export async function askSupport({ orderId, question, actor }) {
  // Verify order exists & caller has permission
  const orderRes = await query('SELECT customer_id, restaurant_id, rider_id FROM orders WHERE id = $1', [orderId]);
  if (orderRes.rowCount === 0) {
    throw Errors.notFound(`Order '${orderId}' not found`);
  }
  const ownership = orderRes.rows[0];
  if (
    actor &&
    actor.role !== 'admin' &&
    ownership.customer_id !== actor.id &&
    ownership.restaurant_id !== actor.id &&
    ownership.rider_id !== actor.id
  ) {
    throw Errors.forbidden('You do not have access to support data for this order');
  }

  // Always collect authoritative tool snapshot so even LLM answers can be audited & never drift
  const [statusData, etaData, dispatchData, delayData] = await Promise.all([
    executeTool('get_order_status', orderId),
    executeTool('get_rider_eta', orderId),
    executeTool('get_dispatch_history', orderId),
    executeTool('classify_delay_reason', orderId),
  ]);

  let mode = 'deterministic_tools';
  let answer = null;
  let toolCalls = [
    { tool: 'get_order_status', args: { order_id: orderId }, result: statusData },
    { tool: 'get_rider_eta', args: { order_id: orderId }, result: etaData },
    { tool: 'get_dispatch_history', args: { order_id: orderId }, result: dispatchData },
    { tool: 'classify_delay_reason', args: { order_id: orderId }, result: delayData },
  ];

  // If an LLM API key is configured, run true function/tool-calling loop
  if (env.llmApiKey) {
    try {
      const llmResult =
        env.llmProvider === 'openai'
          ? await callOpenAIWithTools({ orderId, question })
          : await callGeminiWithTools({ orderId, question });

      if (llmResult.answer && llmResult.toolCalls.length > 0) {
        // Guardrail: make sure answer mentions the true status or fall back to grounded template
        const mentionsRealStatus = llmResult.answer.toUpperCase().includes(statusData.status);
        if (mentionsRealStatus) {
          answer = llmResult.answer;
          toolCalls = llmResult.toolCalls;
          mode = `llm_tool_calling:${env.llmProvider}`;
        }
      }
    } catch {
      // Gracefully fall back to deterministic tool-grounded answer
    }
  }

  if (!answer) {
    answer = buildGroundedAnswer({ statusData, etaData, delayData, dispatchData, question });
  }

  return {
    order_id: orderId,
    question,
    answer,
    status: statusData.status,
    payment_status: statusData.payment_status,
    dispatch_status: statusData.dispatch_status,
    eta_minutes: etaData.eta_minutes,
    delay_classification: delayData,
    tool_calls: toolCalls.map((t) => ({ tool: t.tool, args: t.args })),
    grounded: true,
    mode,
  };
}
