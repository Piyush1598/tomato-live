import crypto from 'crypto';

/**
 * Parse X-Signature header of format:
 *   t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
export function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const parts = headerValue.split(',').map((p) => p.trim());
  let timestamp = null;
  let v1 = null;

  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') timestamp = val;
    if (key === 'v1') v1 = val;
  }

  if (!timestamp || !v1) return null;
  const timestampSec = Number(timestamp);
  if (!Number.isInteger(timestampSec) || timestampSec <= 0) return null;
  if (!/^[a-fA-F0-9]{64}$/.test(v1)) return null;

  return { timestamp, timestampSec, v1: v1.toLowerCase() };
}

/**
 * Compute HMAC-SHA256 signature for "<t>.<rawBody>"
 */
export function computeWebhookSignature(secret, timestamp, rawBody) {
  const payloadBuffer = Buffer.isBuffer(rawBody)
    ? Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody])
    : Buffer.from(`${timestamp}.${rawBody}`, 'utf8');
  return crypto.createHmac('sha256', secret).update(payloadBuffer).digest('hex');
}

/**
 * Build ready-to-send X-Signature header (used by simulator & tests).
 */
export function signWebhookPayload(secret, rawBody, timestampSec = Math.floor(Date.now() / 1000)) {
  const v1 = computeWebhookSignature(secret, String(timestampSec), rawBody);
  return `t=${timestampSec},v1=${v1}`;
}

/**
 * Verify X-Signature using constant-time comparison + replay window check.
 */
export function verifyWebhookSignature({ headerValue, rawBody, secret, toleranceSeconds = 300, nowSec = Math.floor(Date.now() / 1000) }) {
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) {
    return { valid: false, reason: 'INVALID_SIGNATURE_FORMAT' };
  }

  const age = Math.abs(nowSec - parsed.timestampSec);
  if (age > toleranceSeconds) {
    return { valid: false, reason: 'SIGNATURE_TIMESTAMP_OUT_OF_RANGE' };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(parsed.v1, 'hex');

  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  const matches = crypto.timingSafeEqual(expectedBuf, receivedBuf);
  if (!matches) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  return { valid: true, timestampSec: parsed.timestampSec };
}
