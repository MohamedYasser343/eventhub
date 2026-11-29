# Video 26 — Real-Time Backends

- Video URL: https://www.youtube.com/watch?v=wUQryt697cs
- Playlist position: 26; course title numbering: 25. Real-Time Backends.
- Date: 2026-11-29
- Learning status: Complete (owner explicitly requested GitHub upload).
- Implementation status: Not started.
- Source availability: title and numbering rechecked against third-party transcript excerpts and course index; full original recording/transcript not independently reviewed. The lecture's problem and progression from polling to persistent connections and distributed delivery inform this note. Detailed engineering examples, failure analysis and EventHub assignment are supplementary mentor material, not a verbatim transcript.

## Learning objectives

Explain why conventional HTTP request/response does not provide unsolicited updates; compare polling, long polling, SSE and WebSocket; understand protocol handshakes, sockets, memory, heartbeats and connection limits; distribute updates across independent processes; distinguish timely delivery from reliable delivery and database correctness.

## Concepts and internal mechanisms

### 1. Why real-time delivery?
In a shared task board or ticket inventory, one user's committed mutation leaves other clients with stale snapshots. The browser initiates conventional HTTP communication; the server cannot independently initiate an ordinary browser HTTP request. A client can establish a channel that allows subsequent server-driven updates. Web real-time here means low-latency updates, not hard real-time deadlines.

### 2. Polling and long polling

Polling fetches state on an interval. For N clients and interval T seconds, ideal average request rate is N/T; expected detection delay is T/2 if changes occur uniformly, excluding network and processing latency. With 10,000 clients polling every 5 seconds, that is 2,000 requests/s even when nothing changes. Authentication, routing, serialization, cache/database access and bandwidth still cost resources. HTTP keep-alive may reuse connections; polling does not require a fresh TCP connection each time. Conditional GET can reduce response payload, not request count. Avoid overlapping requests and synchronized polling; back off on errors.

Long polling holds a request until a change or bounded timeout, responds, then the client immediately requests again. Non-blocking I/O need not occupy a CPU while waiting, but sockets, buffers and request state remain allocated. Handle timeout, abort and gaps between requests with a cursor or current snapshot.

### 3. Server-Sent Events (SSE)

A client opens an HTTP GET; the server sends a UTF-8 text/event-stream response and keeps it open for multiple events. Each event ends with a blank line.

```text
id: 101
event: tickets.updated
data: {"availableTickets":99}

```

Browser EventSource parses this stream, reconnects automatically and can send Last-Event-ID. The ID alone does not provide replay; the server must retain or reconstruct events. Client writes can use ordinary REST requests. SSE is unidirectional at the application-stream level, easy for notifications, dashboards and streamed text. It is not necessary to change protocols. HTTP/2 can multiplex streams; under HTTP/1.1 browser connection limits can matter. Native EventSource cannot set arbitrary authorization headers; use the existing safe cookie/session scheme where appropriate or a fetch streaming client for bearer authentication, never credentials in URL query strings.

### 4. WebSocket

A full-duplex message protocol: either endpoint can send independently after establishment. In classic HTTP/1.1, the client sends Upgrade: websocket, Connection: Upgrade, Sec-WebSocket-Key and version 13; the server accepts with 101 Switching Protocols and computed Sec-WebSocket-Accept. Subsequent data uses frames rather than HTTP request/response headers for each message. Frames include FIN, opcode, length, optional mask key and payload (plus reserved bits). Client frames are masked, server frames are not; masking is not encryption. Use wss/TLS. HTTP/2 uses extended CONNECT where supported. Text/binary frames, fragmentation and control frames are supported.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: HTTP Upgrade
    S-->>C: 101 Switching Protocols
    C->>S: Subscribe message
    S-->>C: Inventory update
    S-->>C: Ping
    C->>S: Pong
```

Ping/Pong and bounded heartbeat timeouts detect dead connections (e.g., lost Wi-Fi without orderly TCP close). Browsers handle protocol-level ping/pong internally; application-level heartbeat is separate. WebSocket reconnection, authorization and missed-message recovery are application concerns.

| Approach | Best fit | Cost / limitation |
| --- | --- | --- |
| Polling | Infrequent changes, relaxed latency | Repeated work; delay vs load |
| Long polling | Streaming unavailable | Pending requests, repeated HTTP exchanges |
| SSE | Server-to-client notifications, inventory | Persistent stream; text; recovery needed |
| WebSocket | Frequent independent two-way traffic | Protocol/session lifecycle, routing and recovery complexity |

### 5. Connection resources
Each accepted TCP socket typically occupies a process file descriptor on Unix plus kernel buffers and application state; TLS and queues may add memory. Inspect process limits with ulimit -n and actual open descriptors; EMFILE indicates process descriptor exhaustion. One listening port can serve many connections because TCP connections are identified by source IP/port and destination IP/port. The 65K port range is not a global server connection limit, although an intermediary making many outbound connections to the same destination may exhaust ephemeral ports.

Non-blocking I/O (e.g., event loop and OS readiness notifications) avoids a dedicated blocked thread per connection; it does not make connections free. 50,000 connections at an illustrative 32 KiB each consume about 1.53 GiB before other overhead. Measure actual memory rather than adopting a universal per-connection estimate.

### 6. Multi-instance communication and reliability

A local EventEmitter reaches only listeners in its own process. An HTTP write can land on instance B while the recipient's stream is held by A. Redis Pub/Sub distributes a published message to currently subscribed instances, each of which forwards to its own matching clients. A work queue typically distributes work among competing workers instead of broadcasting every job to every worker. Sticky routing alone is insufficient when other users or processes mutate the shared resource.

```mermaid
flowchart TD
    W[Booking request] --> B[Booking service]
    B -->|Atomic transaction| DB[(PostgreSQL)]
    DB -->|Committed result| B
    B -->|Publish update| R[Redis Pub/Sub]
    R --> A[API instance A]
    R --> C[API instance B]
    A -->|SSE| X[Local subscribers]
    C -->|SSE| Y[Local subscribers]
```

Redis Pub/Sub offers at-most-once delivery: disconnected subscribers miss messages. Distinguish transport reliability during a live connection from application-level delivery across reconnects. For inventory, recover the latest authoritative snapshot, not necessarily every intermediate count. For messages or other durable business events, persistent storage and cursor-based catch-up may be required. Redis Streams or Kafka are possible later alternatives, not required here. The database commit and Redis publish are not atomic; a crash between them can lose notification. Reconciliation is needed even if the client socket never disconnects. Transactional outbox is deferred.

### 7. Production behavior and failure scenarios
- Fan-out multiplies outbound work: 50,000 subscribers and 10 updates/sec imply 500,000 deliveries/sec; a 200-byte payload alone implies 100 MB/s before overhead. Use bounded queues, coalescing/latest-state semantics when valid, and measure.
- Respect stream backpressure: a false Node response.write return means wait for drain or apply a bounded slow-client policy, not unbounded buffering. Clean up on close/error.
- Reconnect storms follow deployments or outages; use bounded exponential backoff with jitter where the client controls retries, admission limits and graceful draining. EventSource native retry behavior is not automatically exponential jitter.
- Proxies may buffer output or close idle streams; disable buffering where applicable, send SSE comment heartbeats and align idle timeouts. Reuse lecture 19 shutdown logic to close streams within deadline.
- Authorize subscriptions and avoid broadcasting private booking identities or tokens. Validate Origin where relevant, use existing CORS/auth controls, enforce per-user/IP connection budgets and recheck authorization when necessary.
- Track active streams, delivery failures, Redis disconnects, buffered bytes/slow clients, event-loop lag, memory, latency and reconnect rate. Bound metric cardinality.
- Redis outage must not corrupt or reverse committed bookings. Avoid false success claims about live delivery; record degraded state and recover from PostgreSQL.

## Discussion and misconceptions

The final question posed: user holds a WebSocket on instance A but the booking HTTP request lands on B. How can B notify the user, and are sticky sessions enough? No learner answer was recorded before the upload request. Mentor reference answer: publish the appropriate event through a shared broker; A receives it and forwards to its local authorized connection. Sticky sessions cannot distribute events from other users or processes; routing private booking notifications additionally requires identity-scoped authorization. The normal HTTP booking response remains sufficient for the immediate caller.

Real-time does not imply WebSocket, guaranteed delivery, zero resource cost, or transactional correctness. The inventory UI can be stale; the database must still reject concurrent overselling.

## Key takeaways and references

Choose the smallest communication mechanism meeting latency and direction needs. Keep durable truth in PostgreSQL, propagate changes separately, bound resource use and plan for failure/recovery.

- [Course video](https://www.youtube.com/watch?v=wUQryt697cs)
- [Third-party transcript excerpts](https://www.usetranscribe.io/yt/wUQryt697cs/real-time-backends)
- [Course index](https://playbooklibrary.vercel.app/books/backend-from-first-principles)
- [MDN: Using server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)
- [RFC 6455: WebSocket](https://www.rfc-editor.org/rfc/rfc6455)
- [Redis Pub/Sub delivery semantics](https://redis.io/docs/latest/develop/pubsub/)
- [Node HTTP API](https://nodejs.org/api/http.html)

## EventHub practical assignment — coding agent handoff

**Problem and learning goal:** show live available seats across clients and API processes without weakening the lecture 23 atomic booking invariant. Reuse the native Node/TypeScript backend, PostgreSQL, existing Redis setup, security and observability. Lecture 23 evidence identifies POST /api/v1/events/:id/bookings and transaction-backed seat decrement; inspect current code and confirm route/visibility and Redis configuration before changing anything. Lectures 24/25 implementation remains pending; do not implement those assignments here or bypass milestone approval.

**Scope and expected behavior:** propose SSE GET /api/v1/events/:id/stream (adapt to actual router conventions). Keep writes on existing REST endpoint. Initially emit authorized current availability from authoritative storage, then tickets.updated events only for committed changes. Payload contains event ID and current available seats, no private booking information. Use a monotonic inventory revision if supported or justified by a small approved schema change; otherwise treat notifications as invalidation hints and re-read authoritative state with race-safe ordering. Do not invent a revision from wall-clock time. Prevent late updates from reverting a newer view. Subscribe before snapshot and buffer/coalesce bounded pending notifications or use an equivalent gap-safe synchronization protocol. Reconcile on reconnect and Redis recovery, plus a bounded periodic authoritative refresh or equivalent mechanism for commit/publish failure without disconnect. Keep existing cache invalidation behavior correct; a stale cache is not the source of truth.

```json
{"type":"tickets.updated","eventId":"evt_42","availableTickets":99,"version":101}
```

Example only; version field is conditional on the approved ordering design. Use a dedicated Redis subscription connection as required by the selected client. Do not repurpose a blocked queue connection; verify resource isolation. Single-instance lab first, then two processes sharing PostgreSQL and Redis. No production frontend; curl -N or a small disposable client is sufficient.

### Acceptance criteria and experiments

- Two clients connected to the same event receive committed inventory changes without refreshing. Initial snapshot is current; event-specific subscription does not leak unrelated data.
- Booking failure or rollback emits no success update and changes no stock. Re-run lecture 23 last-ticket/100-buyers regression; no overselling, negative inventory or partial commits.
- Two independent API instances with shared PostgreSQL: connect streams to both; book through either; both converge on the same committed stock. Demonstrate local-only emitter failure before distributed delivery in an isolated lab.
- Disconnect a client, make bookings, reconnect; initial snapshot reflects final state. Test mutation during connection setup and late/out-of-order notifications; final state never remains stale.
- Disconnect Redis subscriber or inject publish failure after database commit; booking remains valid, live delivery degrades observably and clients recover authoritative state within an explicitly documented bounded reconciliation interval.
- Unauthorized or nonexistent/unavailable event subscription fails using existing visibility/auth rules; no private data or credentials in stream or logs.
- Abort clients and simulate slow readers; verify listener/socket cleanup, bounded buffers, no unhandled errors and healthy unrelated HTTP routes. Verify graceful SIGTERM with open streams.
- Gradually load test with synthetic clients; report actual connection count, RSS, descriptor count, delivery latency, throughput, errors and reconnect behavior with commands/environment. No fabricated thresholds or measurements. Compare polling and SSE under a matched workload; record resource trade-offs.
- Preserve existing tests and record typecheck, negative cases and regressions. Note any unexecuted checks explicitly.

**Deferred:** WebSocket product feature, durable replay, Kafka/Redis Streams, transactional outbox, distributed presence, full frontend, payments and new reservation/cancellation logic. Optional isolated protocol experiment only with owner approval. The coding agent must confirm prerequisites and scoped design before implementation.

## Learning completion (ChatGPT)
- [x] Owner explicitly requested GitHub upload of the completed lecture.
- [x] Conceptual notes, discussion and assignment documented.
- [x] Learning status to be recorded independently in docs/PROGRESS.md in this documentation update.

## Implementation evidence (coding agent; initially pending)

No implementation, tests or benchmarks executed for lecture 26.
- [ ] Implementation or reproducible experiment.
- [ ] Acceptance criteria demonstrated.
- [ ] Negative cases and regression checks.
- [ ] Implementation progress updated and learner confirmed.
