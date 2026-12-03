# Lecture 30 — Webhooks: How the server calls you

- Video: https://www.youtube.com/watch?v=eWM0CVReP04
- EventHub lecture number: 30 (the course labels this video 29, duplicating the previous lecture's number; owner explicitly requested local number 30).
- Date: 2026-11-30.
- Learning status: Complete — explicit owner upload request.
- Implementation status: Complete — owner confirmed 2026-12-03 (coding agent evidence below; PR #29).
- Source limitation: The learning session used the published video description and chapter outline, not the full transcript or recording. The explanations, examples, diagrams and assignment below are supplementary engineering material discussed during the session, not verbatim lecture content.

## Learning objectives

Explain HTTP callbacks versus polling; authenticate incoming events; reason about failure, duplicate delivery, ordering, asynchronous processing and durable state; design a reliable outbound webhook provider and recovery path.

## 1. Why webhooks exist

Imagine EventHub uses an external payment provider. A booking cannot safely be confirmed merely because a browser redirects to a success page. The backend needs trustworthy payment state. Polling repeatedly requests that state, even when nothing has changed, and detection latency depends on the polling interval. A webhook instead pushes a notification when an event occurs.

A webhook is an ordinary HTTP request, usually POST, initiated by an event producer toward a registered consumer endpoint. It is not a new protocol, a persistent connection, or a replacement for REST. The external producer is the HTTP client in this interaction. Polling remains useful for recovery and reconciliation.

```mermaid
sequenceDiagram
    participant P as Payment provider
    participant E as EventHub receiver
    participant D as Durable inbox
    participant W as Worker
    P->>E: POST signed payment event
    E->>E: Verify signature and freshness
    E->>D: Persist event with unique identity
    D-->>E: Committed
    E-->>P: 2xx acknowledgement
    W->>D: Claim pending event
    W->>W: Apply idempotent business transition
```

Illustrative mock envelope (not Stripe's real schema):

```json
{"id":"evt_123","type":"payment.succeeded","data":{"booking_id":"booking_456","amount":50000,"currency":"EGP"}}
```

Define the amount unit explicitly (the mock example uses minor units). Verify booking/payment identity, amount, currency and permissible state transitions against authoritative data. Do not trust the browser or arbitrary payload fields to determine price or entitlement.

## 2. Receiving and acknowledging events

A synchronous handler that updates a booking, generates a ticket, sends an email and finally responds risks exceeding the sender's timeout. Separate receiving from processing: authenticate and validate a bounded payload, durably persist it (or enqueue with sufficient durability), then acknowledge promptly. A 2xx means accepted according to the receiver contract, not necessarily that every downstream side effect finished.

Never acknowledge before durable acceptance. A crash after acknowledgement but before saving loses the event. A crash after saving but before acknowledgement may result in duplicate delivery; design for that. A durable inbox with processing state and recovery of abandoned work avoids relying on process memory. If the inbox write and queue notification are separate, a scanner or reliable relay must recover missed notifications.

For local development use a mock provider on the same network; a temporary HTTPS tunnel (e.g. ngrok or Cloudflare Tunnel) can expose a narrowly scoped local endpoint to an actual external provider. Some providers require a challenge/handshake before subscription activation; this verifies endpoint control, not authenticity of subsequent messages. Avoid exposing unrelated development endpoints.

## 3. Security and trust boundaries

HTTPS protects data in transit and authenticates the TLS server; it does not automatically authenticate the sender of a public HTTP callback. IP allowlisting, bearer tokens and Basic auth can supplement provider-specific verification. HMAC authenticates the message using a shared secret; asymmetric signatures allow a receiver to verify with a public key without holding the signing key.

HMAC-SHA256 example using Node's built-in crypto (illustrative mock protocol, not a provider-specific signature format):

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(raw: Buffer, timestamp: string, receivedHex: string, secret: string) {
  if (!/^[a-fA-F0-9]{64}$/.test(receivedHex)) return false;
  const expected = createHmac("sha256", secret)
    .update(timestamp + ".").update(raw).digest();
  const received = Buffer.from(receivedHex, "hex");
  return received.length === expected.length && timingSafeEqual(expected, received);
}
```

Validate timestamp syntax and permitted clock skew separately, and require the timestamp to be signed. Follow the actual provider's canonicalization, header format and rotation procedure. Use raw request bytes rather than JSON.parse followed by JSON.stringify: whitespace, escaping and serialization can change the signature even when parsed data is equivalent. Bound body size and parsing work. Keep secrets in configuration, support controlled rotation, never log secrets or raw sensitive payloads. Constant-time comparison reduces timing leakage, but is not a guarantee that the entire handler is constant-time.

A genuine signed message can be replayed. A signed timestamp with a freshness window limits replay lifetime; durable event identity and idempotency prevent repeated effects inside that window and during legitimate retries. Providers may generate a fresh signature per attempt. Distinguish stable event identity from individual delivery attempts. Do not reject a legitimate late business event merely because its business occurrence timestamp is old when the provider signs a fresh delivery attempt.

Outbound subscriptions introduce SSRF risk: untrusted URLs can target internal services. Require approved HTTPS destinations, enforce URL and resolved-address policy at connection time (including IPv4/IPv6 and DNS changes), deny private/local/link-local and metadata endpoints, disable redirects or revalidate every hop, bound outbound requests, and enforce egress restrictions. An initial string check alone is insufficient. Use explicitly injected local mock endpoints for tests without enabling unsafe production destinations.

## 4. Delivery semantics and idempotency

At-most-once permits loss but not repeat delivery; at-least-once permits duplicates and generally retries under assumptions; exactly-once effects require stronger application invariants. Finite retry budgets mean a webhook can still be lost permanently. Provider policies differ.

```mermaid
sequenceDiagram
    participant P as Provider
    participant A as API instance A
    participant B as API instance B
    participant D as PostgreSQL
    P->>A: event_123
    A->>D: Commit unique event and business effect
    Note over A,P: Response lost or instance crashes
    P->>B: Retry event_123
    B->>D: Check/claim unique event atomically
    D-->>B: Already processed
    B-->>P: 2xx, no duplicate effect
```

The sender cannot reliably distinguish a lost acknowledgement from a failed operation. Idempotency means repeated delivery has the same intended business effect as processing once. An in-memory set is not shared across instances and disappears on restart. SELECT then INSERT without a suitable atomic constraint is race-prone: both instances may see absence and act.

Use a durable unique key scoped to provider/account/event identity as appropriate. For database effects, claim the event and commit the business effect plus processed marker in the same transaction. For a durable inbox, claiming pending work and committing processed status must be recoverable; merely finding an existing pending row does not mean processing finished.

```sql
CREATE TABLE processed_webhooks (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, event_id)
);
```

An INSERT ... ON CONFLICT DO NOTHING RETURNING can gate database effects inside a transaction; on failure roll back both the marker and effects. This simplified schema assumes event IDs are unique within a provider; expand the scope if required. Also enforce a domain invariant (e.g. one payment confirmation or ticket issuance for a specific entitlement), since distinct event IDs can describe the same logical operation. External side effects cannot be made atomic just by wrapping a database transaction around an HTTP call. Use an outbox and a downstream idempotency key or reconciliation.

### Ordering

Events can arrive out of order: Created, Paid, Refunded may arrive Paid, Refunded, Created. Deduplication does not solve ordering. Apply valid state transitions, authoritative versions when provided, or fetch current provider state to reconcile. A delayed event must not regress terminal state. Do not assume event timestamps provide a total order or every earlier event will arrive.

## 5. Retries, backoff and jitter

Retries improve recovery from transient network failures, timeouts and appropriate server errors. Immediate unbounded retries amplify an outage. Exponential backoff increases delay, e.g. 1, 2, 4, 8 seconds, capped by a policy. Jitter spreads retry times to avoid synchronized retry storms (thundering herd). Respect Retry-After where applicable, bound per-request timeouts, classify permanent versus retryable failures, and limit attempts or total elapsed time. Record terminal failures and support deliberate redrive. GitHub's webhook delivery behavior is not identical to every payment provider; consult the provider contract rather than assuming automatic retries.

## 6. EventHub as a webhook provider

Organizers could subscribe to events such as booking.created, booking.confirmed, booking.cancelled, ticket.issued and event.cancelled. These are illustrative event names, not claims that all domain operations already exist.

Naively persisting a booking and then sending HTTP introduces the dual-write problem: a crash between the database commit and the send loses the notification; sending before commit can announce a change that rolls back.

```mermaid
flowchart TD
    A[Booking service] --> B
    subgraph T[One PostgreSQL transaction]
      B[Business change]
      C[Outbox event]
    end
    T --> D[Dispatcher / durable relay]
    D --> E[Delivery for subscriber A]
    D --> F[Delivery for subscriber B]
    E --> G[Signed HTTP POST]
    F --> H[Signed HTTP POST]
```

Insert both the business change and outbox event in one transaction. A separate worker reads committed events and creates durable deliveries, signs requests, sends and records results. A crash between sending and marking delivered can cause duplicate sending; the outbox prevents the dual-write loss, not duplicate HTTP delivery.

Suggested logical tables:

| Table | Responsibility |
| --- | --- |
| webhook_subscriptions | Authorized destinations, selected event types, secret reference |
| outbox_events | Immutable committed domain events |
| webhook_deliveries | One independent delivery per event/subscription, retry state and next attempt |
| webhook_attempts | Bounded, redacted attempt history |

Use a unique event/subscription key when materializing deliveries. Track pending, processing, delivered, retry scheduled and terminal failure; use bounded leases or equivalent recovery to reclaim abandoned work. Multiple workers must claim work atomically; avoid holding DB locks across network requests. A slow subscriber must not block every other subscriber. Define what happens when a subscription is deleted or disabled while work is pending. Record status, latency and attempt count without leaking secrets.

## 7. Event log and reconciliation

Webhooks alone are a notification mechanism; they do not necessarily provide a durable replayable history. For consumers that maintain a full mirror, a persistent event log or authoritative API can restore missing state after downtime. For example, an opaque cursor after event 103 might return events 104–106. Define ordering, retention, pagination, access control, cursor expiry and a full resync strategy. A webhook can signal change while pull-based recovery fills gaps.

| Mechanism | Best fit |
| --- | --- |
| Polling | Periodic status queries and reconciliation |
| Webhooks | Event-triggered cross-system callbacks |
| WebSocket | Persistent bidirectional client communication |
| SSE | Persistent server-to-client updates |
| Queue | Durable asynchronous work within a controlled system |
| Event log | Replay, cursor-based recovery and synchronization |

They are complementary, not interchangeable.

## Production considerations

Track accepted/rejected events, queue age, processing errors, duplicate rate, delivery success/latency, retry depth and terminal failures. Use correlation/event IDs in logs, bounded metric dimensions, retention policies, secret rotation and graceful shutdown. Distinguish HTTP acknowledgement, committed business processing and delivery confirmation. Protect endpoints with payload limits, rate controls and backpressure without dropping accepted events silently. Define reconciliation and redrive operational procedures.

## Discussion and misconceptions

- A webhook is HTTP, not WebSocket, and does not require an always-open connection.
- A valid signature is not proof that an event is fresh or has not been processed.
- A 2xx must follow durable acceptance, not necessarily completed downstream processing.
- At-least-once delivery is not exactly-once business effect; idempotency is not ordering.
- The session's final question was posed but not answered by the learner: instance A commits a payment effect, then crashes before acknowledgement; the retry reaches instance B. How does B know the effect already happened, and is Redis enough?
- Revision guidance (mentor, not learner answer): PostgreSQL is a natural authority when the effect itself is committed there. A Redis-only dedup key has a cross-system atomicity gap (set first risks losing the effect, set last risks duplicates), as well as expiry/eviction/restart considerations. Redis can optimize the path but is not a substitute for the transactional invariant. External effects require additional protections.

## Key takeaways and references

Problem-first map: polling waste → push; forgery → authentication; replay → signed freshness and durable identity; slow handlers → durable inbox; duplicates → atomic idempotency; reordering → valid state transitions/reconciliation; transient delivery failure → bounded retries and jitter; dual writes → transactional outbox; missed history → replayable log/API; untrusted destinations → SSRF controls.

Further reading (supplementary references, not evidence of full lecture transcript):
- Course video: https://www.youtube.com/watch?v=eWM0CVReP04
- Stripe webhook documentation: https://docs.stripe.com/webhooks
- GitHub webhook best practices: https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks
- Node crypto: https://nodejs.org/api/crypto.html
- OWASP SSRF prevention: https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
- Transactional outbox: https://microservices.io/patterns/data/transactional-outbox.html
- Backoff and jitter: https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/

## EventHub practical assignment — coding agent handoff

Problem: receive trustworthy synthetic payment notifications and notify external organizer systems without duplicate business effects or lost committed events. Reuse existing native Node/TypeScript HTTP, PostgreSQL, queue/worker, observability, graceful shutdown, atomic booking and multi-instance infrastructure where applicable. Inspect actual repository state and domain model first; the mentor did not inspect current implementation. Do not alter existing booking semantics or invent real payments. If the present model lacks payment/ticket state, use an isolated mock confirmation effect or a minimal approved domain increment rather than a broad rewrite.

Suggested staged exercise:
1. Create a local mock payment provider and signed callback receiver. Use a documented synthetic schema and raw bytes; validate timestamp and identity, bound body size, persist durable inbox state before 2xx.
2. Add worker processing with transactional idempotency and an existing booking invariant. Simulate duplicate and reordered events across two API instances and recover pending work after restart.
3. Add a transactional outbox for one existing committed event, independent deliveries for two authorized mock organizer subscribers, signing, bounded retry/backoff/jitter and redacted logs. Use local test transport with explicit fixture-only destination policy; production outbound policy must reject unsafe endpoints.
4. Demonstrate failure recovery and document actual results. A replayable public event API is a design discussion/stretch, not required in this lesson.

Acceptance criteria / experiments:
- Valid signed mock callback is durably accepted; invalid/missing signatures, altered raw bytes, malformed payloads, expired or future-skewed signatures and unknown/mismatched payment references are rejected or safely quarantined per documented contract without unauthorized business effects.
- Same event submitted repeatedly and concurrently through two instances causes one durable business effect; distinct events for the same logical payment cannot duplicate the effect or oversell inventory.
- Inject failure before acceptance (no successful acknowledgement), after inbox commit but before response (retry safe), and during worker transaction (rollback/recovery). Restart with pending work and demonstrate recovery.
- Deliver a later state followed by a stale earlier event; no invalid transition or regression. Reconcile ambiguous state.
- Roll back a business change and verify no outbound event; commit it and interrupt dispatch, then recover the pending event. A lost outbound response can trigger duplicate delivery without duplicate mock subscriber effect.
- One subscriber succeeds and one transiently fails: retry only the failed delivery, record attempts, eventually deliver or record terminal failure; use deterministic test clocks/randomness where useful.
- Verify outbound destination restrictions, DNS/redirect policy or a testable policy boundary, timeout, redaction and bounded retries. Reject unsafe internal targets outside fixture-only mode.
- Run relevant existing HTTP, authorization, booking concurrency, graceful shutdown and queue regressions. Record commands, observed outputs and limitations; no invented results.

Deferred: real payment integration, frontend, general-purpose public webhook marketplace, cross-region exactly-once claims, Kafka/event-streaming infrastructure, and a full event-log replay service. Keep the implementation incremental and obtain owner approval before expanding domain scope.

## Learning completion (ChatGPT)

- [x] Owner explicitly requested upload under local number 30.
- [x] Concepts, discussion, unanswered question and practical assignment documented.
- [x] Learning status recorded independently in progress tracker (documentation update).
  
## Implementation evidence (coding agent; pending)

No implementation, tests or benchmarks were performed or verified by the mentor for this lecture. Preserve these notes; append evidence and update implementation status only after demonstrated results and owner confirmation.

## Implementation evidence (coding agent, 2026-12-03)

Status: **complete — owner confirmed 2026-12-03** (PR #29). The learner's answer to the open cross-instance/Redis question is still not recorded. Environment: Linux, Node v24.22.1, branch `feat/lecture-30-webhooks`, local PostgreSQL 17 and Redis containers from the existing compose setup. Decision: [ADR-028](../decisions/028-webhooks-inbox-outbox.md) (accepted 2026-12-03).

**Domain increment (isolated, no booking semantics changed).** Bookings had no payment state and events have no price. Migration `011_webhooks.sql` adds `payment_intents`, a mock-only table with one row per booking (`UNIQUE booking_id`) holding the authoritative amount and currency, with states `pending → paid → refunded`. Rows are created by trusted code only; there is no checkout route. Payment events never touch inventory, so "cannot oversell" holds by construction. This was not demonstrated as a separate race. The migration also adds `webhook_inbox`, `webhook_subscriptions`, `outbox_events`, `webhook_deliveries` and `webhook_attempts`.

**Delivered.**
- `backend/src/modules/webhooks/`:
  - `signature.ts`: HMAC-SHA256 over `t.` + raw bytes, `timingSafeEqual`, rotation.
  - `receiver.ts`: `POST /api/v1/webhooks/mockpay`.
  - `inbox.ts`: PostgreSQL poller and payment state machine.
  - `outbox.ts`: materialize and deliver, with leases, backoff and full jitter.
  - `destination.ts` and `transport.ts`: SSRF policy and a pinned-DNS, bounded POST.
  - `admin.ts`: trusted subscription and payment helpers.
  - `mock-provider.ts`.
  - `worker-main.ts`: `npm run webhooks:worker`.
- Outbox insert in `PgBookingRepository.book`.
- Config `parseWebhookConfig`; production refuses `WEBHOOK_ALLOW_LOOPBACK_HTTP`.
- OpenAPI path plus a contract test.
- `test/webhooks.test.ts` (26 tests) and `experiments/webhooks-lab.ts`.

**Mock protocol (synthetic, not a real provider's).**
- Header: `X-MockPay-Signature: t=<unix>,v1=<hex>`.
- Body: `{id: "evt_…", type, data: {payment_id, booking_id, amount (minor units), currency}}`.
- Response contract:

| Status | Meaning |
| --- | --- |
| 401 | Any signature problem (nothing parsed or stored) |
| 400 / 422 | Authenticated but unusable body |
| 413 / 415 | Body or media-type limits |
| 503 | No secret configured |
| 200 | Only after the inbox `INSERT … ON CONFLICT DO NOTHING` committed (`duplicate: true` on redelivery) |

Unknown types and unknown or mismatched references are accepted, then ignored or quarantined by the worker.

**Commands and observed results**

| Command | Result |
| --- | --- |
| `npm test` (baseline, before changes) | 439/440. The failure was `provider slower than the processing timeout…` in `jobs.test.ts`, the jobs test already recorded as load-sensitive. |
| `npx tsx … --test test/webhooks.test.ts` | 26/26 pass |
| `npm test` (first full run with changes) | 465/467. (1) `postgres.test.ts` hard-codes the migration and table list; updated for `011` and the six tables, then 16/16. (2) `jobs.test.ts` `ambiguous send…`: re-run alone 3 times, 17/17 each time, so it is load-sensitive and not caused by this change. |
| `npm test` (final) | **467/467** |
| `npm run typecheck` | clean |
| `npm run api:types && npm run api:check` | Lint valid with no warnings (a first draft's `anyOf: [ref, {}]` raised one warning; replaced). Compat: no breaking changes against the baseline. Contract tests 9/9. |

**Acceptance criteria → evidence (tests in `test/webhooks.test.ts` unless noted)**
- Valid signed callback durably accepted before 200, with redelivery answering duplicate (one row). Rejected with 401 and nothing stored:
  - missing, garbage or wrong-secret signature
  - altered raw bytes (one added space)
  - timestamp swapped inside the header
  - expired (−301 s) or future-skewed (+301 s) timestamp

  Signed but unusual whitespace is accepted (the MAC covers bytes). Other rejections: 400 for malformed JSON, 422 for a bad envelope or data, 413 above 8 KiB, 415 for the wrong media type. The previous secret is accepted during rotation. An unconfigured receiver answers 503.
- Unknown payment → `quarantined/unknown-payment`. Wrong amount, currency or booking → `quarantined/mismatch`. Payment unchanged in every case.
- Same event 10× concurrently through two receivers (separate pools and listeners), then two workers: one row, one `applied`, payment `paid`. Six distinct event ids for one payment, processed by three concurrent workers: exactly 1 `applied` and 5 `no-op`. Seats changed only by the booking itself.
- Failure injection:
  - Before acceptance: 5xx and no row; the retry succeeds.
  - After the inbox commit, before the response: the retry is a `duplicate`, applied once.
  - Inside the worker transaction: payment still `pending`, inbox `pending` with attempts 1. A fresh worker on a fresh pool (restart) then applies it.
- Ordering:
  - Refund, then a stale success → stays `refunded` (`no-op`).
  - Refund before success, with the provider lookup (fetched outside the transaction) → `applied-reconciled`; the late success is a `no-op`.
  - Without a lookup → deferred with backoff (`drain` returns 0 before it is due), then after 3 attempts `quarantined/needs-reconciliation`, payment untouched.
- Outbox:
  - A booking rolled back via the existing `afterDecrement` seam leaves no outbox row; a committed one has exactly one (payload without buyer identity).
  - Two of the organizer's subscribers: A delivered at once, B 503 then retried alone (attempts 1 and 2), the same signed `X-EventHub-Event-Id` on all three requests. Another organizer's subscription gets nothing.
  - Dispatcher killed after the POST but before recording: the row stays `processing`, and a live lease is not stolen. After lease expiry it is re-sent: 2 HTTP deliveries, 1 subscriber effect (dedup).
  - Outbox events committed while no dispatcher ran are delivered later.
- Retries and limits:
  - 410 → `failed/rejected` after 1 attempt.
  - 302 → `failed/redirect-not-followed`; the Location target was never contacted.
  - 500 → `failed/http-500;attempts-exhausted` after 3 attempts.
  - A hanging subscriber times out at 300 ms while the healthy one is delivered in the same round.
  - A disabled subscription → `cancelled`.
  - Backoff with `random = 0.5`, base 1 s and cap 10 s: 500, 1000, 2000, 4000, 5000, 5000 ms. `Retry-After: 7` → 7000 ms, and it is capped.
- SSRF:
  - The production policy rejects http, loopback, 10/8, 169.254.169.254, `[::1]`, `[::ffff:127.0.0.1]`, `[::ffff:a9fe:a9fe]`, ULA, link-local, 192.168/16, CGNAT, 0.0.0.0, `localhost`, credentials in the URL and non-http schemes.
  - The connect-time lookup refuses names resolving to loopback (rebinding) or to a public+private mix. Even the fixture policy refuses a name resolving to 192.168.1.1. Zero requests reached the subscriber.
  - A subscription stored under the fixture policy is failed as `destination-blocked` by a production-policy dispatcher, never sent.
- Redaction: captured logs contain `webhook.accepted`, `webhook.rejected` and `webhook.delivery`, but none of the subscription secret, the receiver secret, the URL path or query, or the payment id.
- Config: short secret, previous-without-current, an out-of-range tolerance, and the fixture flag with `APP_ENV=production` are all rejected.

**Mutation checks (temporary; each file was restored from a backup copy).** Removing the outbox insert: 9 of 26 webhook tests failed. This was re-measured after the commit without output truncation; a first run whose output was cut off was not counted. Removing the payment state guard: 3 failed (distinct-ids invariant and both ordering tests). Removing timestamp freshness: 1 failed (the 401 test). Evidence of the restore: the later full run passed 467/467, including every test a mutation broke, and after the committed re-measurement `git diff` was empty.

**Multi-process lab** (`npm run experiment:webhooks`, test database). Two real `src/server.ts` processes plus one `webhooks:worker` process. Observed output:
- Same event ×10 alternating between the processes: all 200, created 1, duplicates 9. Distinct event for the same payment: 200. Forged signature: 401. Stale (−600 s): 401.
- With the worker down: both inbox rows `pending`, payment `pending`, 1 un-materialized outbox event (booking made through API A).
- Worker started: caught up in about 200 ms. Inbox `applied` and `no-op`, payment `paid`, the subscriber received `evt_1` with a valid signature, delivery `delivered` (204, attempt 1).
- SIGTERM: `draining_started → step_done ×2 → complete`, exit code 0.
- 9 worker log lines, 0 containing a secret or the subscriber path.
- A first lab run timed out because the children loaded `test/setup.ts`, which removes `WEBHOOK_ALLOW_LOOPBACK_HTTP`. The worker then correctly refused the loopback subscriber as `destination-blocked`. The lab now passes the already-prepared environment to its children.

**Follow-up commit (same day).** These changes came after the 467/467 full run:
- Blocked `::/96` (IPv4-compatible IPv6), with assertions for `::7f00:1` (blocked) and a public IPv6 address (allowed).
- Added the webhook receiver to the OpenAPI scope text.
- Corrected the mutation counts above.

Verified with `test/webhooks.test.ts` 26/26, `test/contract.test.ts` 9/9 (run one at a time), `npm run typecheck` clean and `api:check` clean. The full suite was not re-run after this follow-up.

**Limitations and deferred.**
- The "two instances" in the unit tests are two pools and listeners in one OS process; real separate processes are only in the lab.
- No real provider, public subscription API, redrive endpoint, or event-log replay.
- Subscription secrets are plain text in PostgreSQL (learning simplification, see ADR-028).
- The SSRF defense is application-level only (no network egress rules).
- No load or latency measurements were taken.
- No retention: nothing prunes `webhook_inbox`, `outbox_events`, `webhook_deliveries` or `webhook_attempts` yet. The production notes call for a retention policy (deferred).
- The learner's open question (instance A commits then crashes; how does B know, and is Redis enough?) is answered by the code (PostgreSQL inbox primary key plus a transactional effect) but still needs the learner's own answer.
