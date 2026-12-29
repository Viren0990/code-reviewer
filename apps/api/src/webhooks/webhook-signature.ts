import { createHmac, timingSafeEqual } from 'node:crypto';

// Verifying that a webhook really came from GitHub (Day 8, decision 008). Pure: no Nest,
// no network, so it's unit-tested directly.

/** GitHub's header: `X-Hub-Signature-256: sha256=<64 hex chars>`. */
const SIGNATURE_PREFIX = 'sha256=';

/** What a correct header would be for this body: HMAC-SHA256 of the raw bytes, keyed by the shared secret. */
export function signWebhookBody(secret: string, rawBody: Buffer): string {
  return (
    SIGNATURE_PREFIX +
    createHmac('sha256', secret).update(rawBody).digest('hex')
  );
}

/**
 * True only if `signatureHeader` is the HMAC of exactly these bytes under our secret.
 *
 * - **Raw bytes:** the HMAC covers the body as GitHub sent it. Re-serializing parsed JSON
 *   (`JSON.stringify(req.body)`) changes whitespace, key order and escapes, so a genuine
 *   webhook would fail.
 * - **Constant time:** `===` stops at the first differing character, so response times
 *   leak how much of a forged signature was right. `timingSafeEqual` always compares
 *   every byte.
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader?.startsWith(SIGNATURE_PREFIX)) return false;

  const expected = Buffer.from(signWebhookBody(secret, rawBody));
  const received = Buffer.from(signatureHeader);

  // timingSafeEqual throws on different lengths. A length mismatch reveals nothing
  // secret (every valid signature has the same length), so return early.
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}
