# ADR-028: Webhooks through a PostgreSQL inbox and transactional outbox

Status: Accepted (owner approved 2026-12-03)
Date: 2026-12-03
Related lecture: [30 — Webhooks](../lectures/30-webhooks.md)

## Context
Lecture 30 asks EventHub to receive trustworthy payment notifications and to notify organizer systems, without duplicate business effects or lost committed events. Bookings (lecture 23) take seats at booking time and have no payment state; events have no price. Real payment integration is deferred.

## Decision
- **Isolated mock payment state.** New table `payment_intents` (one per booking, `UNIQUE booking_id`, `pending -> paid -> refunded`). It holds the authoritative expected amount and currency. Rows are created by trusted code only (`modules/webhooks/admin.ts`); there is no public checkout route. Booking semantics and inventory are unchanged, so payment events cannot oversell.
- **Mock provider protocol (synthetic, not a real provider's).** `POST /api/v1/webhooks/mockpay`, header `X-MockPay-Signature: t=<unix>,v1=<hex HMAC-SHA256("<t>." + raw body)>`. The receiver bounds the body (8 KiB), verifies the signature over the raw bytes before parsing, and accepts a signed timestamp within ±300 s (configurable 30–900). It accepts a current and a previous secret (rotation). Envelope: `{id: "evt_…", type, data}`; `payment.succeeded` and `payment.refunded` need `data = {payment_id, booking_id, amount (minor units), currency}`.
- **Durable inbox before acknowledgement.** `webhook_inbox` has primary key `(provider, event_id)`. The receiver does `INSERT … ON CONFLICT DO NOTHING` and answers 200 only after that statement commits (`duplicate: true` for a redelivery). Response contract: 401 for any signature problem (nothing parsed or stored), 400/422 for an authenticated but unusable body, 413/415 for limits, 503 when no secret is configured. Unknown types and unknown or mismatched payment references are accepted and later ignored or quarantined, because the provider cannot fix them by retrying.
- **Processing: a PostgreSQL poller, not BullMQ or Redis.** `InboxProcessor` claims one row with `FOR UPDATE SKIP LOCKED`, locks the payment row, applies a conditional transition (`… WHERE status = <expected>`), and marks the inbox row, all in one transaction. A crash rolls back both, and the row stays pending for any worker (restart recovery). A queue would add back the inbox→queue dual write, and a Redis dedup key cannot be atomic with the PostgreSQL effect.
- **Ordering.** A stale success after a refund is a recorded no-op. A refund that arrives while the payment is still pending is ambiguous. If an authoritative provider lookup is configured, it is fetched *outside* the transaction and the transaction is re-run (`applied-reconciled`). Otherwise the row is deferred with backoff, then quarantined as `needs-reconciliation`. The system never guesses.
- **Transactional outbox for `booking.created`.** `PgBookingRepository.book` inserts the outbox row in the booking transaction. The payload has booking id, event id and quantity, and no buyer identity. `WebhookDispatcher.materialize()` creates one `webhook_deliveries` row per matching subscription of the event's organizer (`UNIQUE (outbox_id, subscription_id)`).
- **Delivery.** The dispatcher claims due deliveries with a lease token in a short statement, then sends with no transaction open. It records the result only if it still holds the lease. Requests are signed (`X-EventHub-Signature`, same scheme, fresh per attempt). `X-EventHub-Event-Id` is stable, so subscribers can deduplicate. Retry rules:
  - 2xx: delivered.
  - 408, 429, 5xx, timeout, network error: retry with capped exponential backoff and full jitter (injectable random and clock), honoring `Retry-After` up to the cap.
  - Other 4xx and every 3xx (redirects are never followed): terminal failure.
  - After `maxAttempts` (default 6): failed.
  
  Every attempt is recorded in `webhook_attempts` (status, error class, latency). The guarantee is at-least-once.
- **SSRF policy.** `checkUrl` runs at subscription creation and before each send:
  - https only
  - no credentials in the URL
  - no `localhost`
  - no blocked literal IP: private, loopback, link-local/metadata, CGNAT, ULA, multicast, documentation and IPv4-mapped ranges (`net.BlockList`)
  
  The transport's custom `lookup` checks every address DNS returns, at connect time. This is the defense against DNS rebinding. A fresh socket is used per request (`agent: false`).
- **Fixture flag.** `WEBHOOK_ALLOW_LOOPBACK_HTTP=1` opens only http and loopback, for local mock subscribers. Private ranges stay blocked. Config refuses the flag when `APP_ENV=production`.
- **Worker.** `npm run webhooks:worker` runs one loop: inbox drain, materialize, deliver. Shutdown follows lecture 19: stop the loop, let the iteration finish, then end the pool.

## Trade-offs and consequences
- Delivery is at-least-once. A crash after a send but before recording it re-sends after the lease expires. Subscribers must deduplicate.
- Subscription secrets are stored in plain text in PostgreSQL. This is a learning simplification; production would use a secret-manager reference or envelope encryption. They are never logged or returned.
- Polling adds latency of up to `WEBHOOK_POLL_MS`. `LISTEN/NOTIFY` could wake the worker but is not needed yet.
- The `owner_id` on an outbox row is captured at commit time. A later ownership change does not redirect old events.
- Deleting a subscription cascades to its pending deliveries. Disabling one cancels them at send time.
- There is no public subscription API, redrive endpoint or replayable event log (deferred). Operators redrive by setting a row back to `pending`.
- The SSRF checks are application-level. Production should also enforce network egress rules.
- Reversible: revert migration 011 (rollback statement in its header) and remove `modules/webhooks` and the outbox insert.
