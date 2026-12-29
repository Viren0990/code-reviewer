# 008: Receiving GitHub webhooks

## Context

GitHub tells the App about installs, pushes and pull requests by POSTing webhooks to a
public URL. Anyone on the internet can POST to that URL too, GitHub delivers each event
*at least once* (redeliveries reuse the delivery ID), and it gives up on a request after
10 seconds.

## Decision

**`POST /webhooks/github`** (`webhooks.controller.ts`, `webhooks.service.ts`) runs four steps:

1. **Verify** `X-Hub-Signature-256`: HMAC-SHA256 of the **raw body bytes** under
   `GITHUB_WEBHOOK_SECRET`, compared with `timingSafeEqual`. Anything else → `401`. This
   comes first, so an unverified request never touches the database or the queue.
2. **Parse** the body only after it's verified. Missing delivery or event header → `400`.
3. **Dedupe** by inserting into `webhook_deliveries` (unique `delivery_id`). `P2002` means
   already accepted → `200 {status: "duplicate"}`.
4. **Enqueue** on the `webhooks` queue with `jobId = deliveryId` → `202 {status: "queued"}`.
   If the enqueue fails, **delete the delivery row** (a compensating action) and answer
   `503`, so a later redelivery isn't mistaken for a duplicate of something never queued.

**Raw body for one route.** `main.ts` turns off Nest's built-in parser and registers
`express.raw` (25 MB, GitHub's maximum payload) for `/webhooks/github`, and
`express.json` (100 kB) for everything else.

**The job carries the payload.** A webhook payload is an immutable fact about the past, so
it can't go stale, which was the reason indexing jobs carry only IDs. The worker
(`webhooks.processor.ts`, concurrency 5) routes by event. On Day 8 it only logs; the
installation, push and pull_request handlers arrive on Days 10–12.

**Local development** goes through the App's smee.io channel. `npm run webhooks:relay`
reads the channel URL from GitHub (`GET /app/hook/config`) and forwards to
`localhost:3001`, headers and body unchanged, so signatures still verify.

## Alternatives considered

- **`JSON.stringify(req.body)` for the HMAC:** re-serializing changes whitespace, key order
  and escapes, so genuine webhooks would fail. (Tested: reformatted JSON is rejected.)
- **Nest's `rawBody: true`:** keeps both a parsed body and a raw copy for every route,
  and the size limit would stay 100 kB for all or become 25 MB for all. A per-route raw
  parser gives webhooks 25 MB and leaves every other route at 100 kB.
- **`===` on the signature strings:** stops at the first differing character, which can
  leak, through response timing, how much of a forged signature was right.
- **Dedupe with BullMQ's `jobId` alone:** completed jobs are removed after 1,000, so a late
  redelivery would run again. The database row is permanent and atomic; `jobId` is a
  second guard.
- **Store payloads in Postgres** (a `payload jsonb` column) and enqueue only the ID: keeps
  Redis small and allows replaying history, at the cost of a large write per event and
  a migration. Revisit if Redis memory becomes a concern (Day 19).
- **A transactional outbox** (write the delivery and an "outbox" row in one transaction,
  and a separate process moves rows to the queue): no gap between insert and enqueue at
  all. More moving parts than a compensating delete needs at this scale.

## Consequences

- During development, GitHub's "Recent deliveries" page shows **smee's** response (always
  `200`), not ours. Our `401`/`503` answers only appear in our own logs. In production,
  with no relay, GitHub sees the real status codes.
- **A narrow race remains:** if two copies arrive together and the first fails to enqueue,
  the second may already have answered "duplicate" before the first deletes its row. That
  event would then need a manual redelivery. It needs a Redis outage at the exact moment
  GitHub sends a duplicate.
- `webhook_deliveries` grows with every event; Day 19 adds retention using its
  `received_at` index.
- GitHub's numeric delivery IDs (in the deliveries API) exceed 2^53, so tools must read
  them from the raw JSON text. The `X-GitHub-Delivery` header is a GUID, so the endpoint
  is unaffected.
