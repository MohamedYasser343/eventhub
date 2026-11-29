# ADR-025: Live seat counts over SSE, Redis Pub/Sub and a database revision

Status: Proposed (awaiting owner confirmation)
Date: 2026-11-29
Related lecture: [26 — Real-Time Backends](../lectures/26-real-time-backends.md); builds on [ADR-022](022-booking-atomic-decrement.md)

## Context
Clients that show remaining seats go stale as soon as someone else books. The write path (lecture 23) is correct and must stay that way; what is missing is a way to push committed changes to many clients served by several API processes, without the push ever becoming a source of truth.

## Options
- **Do nothing / client polling.** Simple, but at N clients and interval T costs N/T requests per second even when nothing changes, and staleness averages T/2.
- **WebSocket.** Full duplex, not needed: writes already go through REST.
- **SSE + in-process emitter.** Works for one process only; a booking landing on instance B never reaches a stream held by A.
- **SSE + Redis Pub/Sub + database revision + periodic reconciliation (chosen).**
- Redis Streams / Kafka / transactional outbox: durable replay is not needed for "current seats" and is deferred.

## Decision
- **Transport:** `GET /api/v1/events/:id/stream` (`text/event-stream`). First frame `tickets.snapshot`, later frames `tickets.updated`, payload `{type, eventId, availableTickets, version}` only. `id:` is the revision. Public, exactly like `GET /events/:id`; a per-process total and per-address stream budget (`SSE_MAX_STREAMS`, `SSE_MAX_STREAMS_PER_ADDRESS`) answers 429, and a draining process answers 503.
- **Ordering (small schema change, migration 010):** `events.seats_version BIGINT`, bumped by a trigger on every change of `seats` (bookings, PUT/PATCH, manual SQL) inside the same row lock and transaction. Revision order therefore equals commit order. Never derived from a wall clock. A client only moves forward: a notification with `version <= lastShown` is dropped.
- **Messages carry the full state** (`seats` + `version`), so a notification is not an invalidation hint that needs a re-read. Latest-state semantics: per client at most one pending state is retained.
- **Gap-safe subscribe:** register the client, then read the snapshot from PostgreSQL (never the cache), send it, then flush the newest pending state only if it is newer.
- **Cross-process:** Redis Pub/Sub on `REDIS_URL` over two connections dedicated to this feature (one in subscriber mode, one publisher), separate from the cache client and from the queue Redis (`noeviction`, durable, a different purpose). Publish happens after COMMIT in `BookingService`, local clients are served immediately, and the copy that returns through Redis is dropped by the version check. With no `REDIS_URL` the hub runs single-process.
- **Self-healing:** one authoritative query for all watched events every `INVENTORY_REFRESH_MS` (default 15 s), and immediately whenever the Redis subscription becomes ready again. This bounds staleness after a lost notification (publish failure, subscriber outage, crash between commit and publish) with no client disconnect.
- **Slow and dead peers:** `write() === false` pauses writes until `drain`; a client blocked longer than `SSE_STALL_TIMEOUT_MS` is disconnected; `: ping` comments every `SSE_HEARTBEAT_MS` (not queued behind a full buffer).
- **Shutdown (lecture 19):** a `streams-close` step ends every stream before `http-close` (open streams never finish by themselves); the broker connections close in `realtime-close`, after in-flight requests.
- **Observability:** `eventhub.realtime.streams` (gauge), `eventhub.realtime.events{outcome}` (fixed outcomes), log events `realtime.degraded`, `realtime.recovered`, `realtime.publish_failed`, `realtime.reconcile_failed`, `realtime.slow_client_closed` (ids only).

## Trade-offs and consequences
- Redis Pub/Sub is at-most-once; correctness of what a client eventually shows comes from the database revision and the refresh, not from the broker. A client can be up to one refresh interval stale after a lost message. Not every intermediate count is delivered (a slow client sees the newest one); this is deliberate for inventory and would be wrong for a chat-like feature.
- The commit and the publish are not atomic. Reconciliation covers it; a transactional outbox is deferred.
- Every instance receives every inventory message and filters locally. Fine for this size; per-event channels or sharding is a later optimisation.
- Cost per reconciliation is one indexed query per instance per interval, independent of the number of clients.
- Simplifications: the stream is public (events are public); no per-user authorization data is streamed, so nothing needs rechecking; `Last-Event-ID` is accepted by browsers but ignored, because every connection starts from a fresh snapshot; the in-memory budget is per process (a global budget needs shared state).
- Reversible: drop the route, the hub and migration 010's trigger/column (rollback SQL is in the migration header).

## Evidence
See [lecture 26 evidence](../lectures/26-real-time-backends.md#implementation-evidence-coding-agent). Not tested: a real reverse proxy in front of SSE, TLS, HTTP/2 multiplexing, browsers' native `EventSource`, and more than a few hundred connections.
