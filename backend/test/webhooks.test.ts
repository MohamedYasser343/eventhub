// Lecture 30: webhooks. Inbound (signed mock payment callbacks -> durable inbox -> idempotent worker) and
// outbound (transactional outbox -> independent signed deliveries -> bounded retries). Synthetic data only;
// "two instances" below = two receivers/processors with their OWN pg.Pool and HTTP listener in one OS process
// (the two-process run is experiments/webhooks-lab.ts).
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { pool } from "../src/db/pool.ts";
import { logSink } from "../src/observability/logger.ts";
import { parseWebhookConfig, ConfigError } from "../src/config.ts";
import { PgBookingRepository } from "../src/modules/bookings/repository.ts";
import { createMockPayReceiver, MAX_WEBHOOK_BYTES } from "../src/modules/webhooks/receiver.ts";
import type { ReceiverFaults } from "../src/modules/webhooks/receiver.ts";
import { InboxProcessor } from "../src/modules/webhooks/inbox.ts";
import { WebhookDispatcher } from "../src/modules/webhooks/outbox.ts";
import { createHttpTransport } from "../src/modules/webhooks/transport.ts";
import type { Transport } from "../src/modules/webhooks/transport.ts";
import { checkUrl, isBlockedAddress, PRODUCTION_POLICY } from "../src/modules/webhooks/destination.ts";
import { verify } from "../src/modules/webhooks/signature.ts";
import { createPaymentIntent, createSubscription } from "../src/modules/webhooks/admin.ts";
import { MockPayProvider } from "../src/modules/webhooks/mock-provider.ts";
import type { MockPayment } from "../src/modules/webhooks/mock-provider.ts";
import { dbOwnerOf } from "./db.ts";
import { userToken, useServer } from "./helpers.ts";

const srv = useServer();
const SECRET = process.env["MOCKPAY_WEBHOOK_SECRET"]!; // synthetic, set by test/setup.ts
const FIXTURE = { allowLoopbackHttp: true }; // fixture-only policy for local mock subscribers
const provider = new MockPayProvider(SECRET);
const url = () => `${srv.base}/api/v1/webhooks/mockpay`;
const extraPools: pg.Pool[] = [];
const servers: Server[] = [];
let attendee = { id: 0, token: "" };
let organizerId = 0;
let pays = 0;

const newPool = () => {
  const p = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 4 });
  extraPools.push(p);
  return p;
};
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<string> {
  const s = createServer((req, res) => void Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }));
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
async function bookingId(): Promise<number> {
  const r = await fetch(`${srv.base}/api/v1/events/1/bookings`, { method: "POST", headers: { Authorization: `Bearer ${attendee.token}` } });
  assert.equal(r.status, 201);
  return ((await r.json()) as { data: { id: number } }).data.id;
}
async function newPayment(amount = 50_000): Promise<MockPayment> {
  const p: MockPayment = { payment_id: `pay_t${process.pid}x${++pays}`, booking_id: await bookingId(), amount, currency: "EGP" };
  await createPaymentIntent(pool, { id: p.payment_id, bookingId: p.booking_id, amountMinor: amount, currency: "EGP" });
  return p;
}
const inboxRow = async (id: string) =>
  (await pool.query<{ status: string; outcome: string | null; attempts: number }>("SELECT status, outcome, attempts FROM webhook_inbox WHERE event_id = $1", [id])).rows[0];
const payStatus = async (id: string) => (await pool.query<{ status: string }>("SELECT status FROM payment_intents WHERE id = $1", [id])).rows[0]?.status;
const inboxCount = async () => Number((await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM webhook_inbox")).rows[0]!.n);

// Root-level before hooks are not ordered after useServer's, so one-time setup runs in the first beforeEach.
beforeEach(async () => {
  if (!attendee.token) {
    const u = await userToken(srv.base, "attendee");
    attendee = { id: u.id, token: u.token };
    organizerId = (await dbOwnerOf(1))!;
  }
  await pool.query("TRUNCATE webhook_inbox, outbox_events, webhook_subscriptions RESTART IDENTITY CASCADE");
  await pool.query("UPDATE events SET seats = 1000 WHERE id = 1");
});
after(async () => {
  for (const s of servers) s.closeAllConnections(), s.close();
  await Promise.all(extraPools.map((p) => p.end()));
});

// ---------------------------------------------------------------- inbound: receiver

test("a valid signed callback is stored durably before 200; a redelivery is a 200 duplicate, still one row", async () => {
  const p = await newPayment();
  const body = JSON.stringify(provider.event("payment.succeeded", p, "evt_valid_1"));
  const r1 = await provider.send(url(), body);
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { received: true, duplicate: false });
  assert.equal((await inboxRow("evt_valid_1"))?.status, "pending", "row committed when the 200 was sent");
  const r2 = await provider.send(url(), body); // fresh signature, same event identity
  assert.deepEqual(await r2.json(), { received: true, duplicate: true });
  assert.equal(await inboxCount(), 1);
  assert.equal(await payStatus(p.payment_id), "pending", "the receiver applies nothing itself");
});

test("unauthenticated or tampered callbacks are 401 and leave no trace", async () => {
  const p = await newPayment();
  const raw = Buffer.from(JSON.stringify(provider.event("payment.succeeded", p, "evt_bad_1")));
  const now = Math.floor(Date.now() / 1000);
  const cases: [string, Promise<Response>, string][] = [
    ["missing header", provider.send(url(), raw, { signature: null }), "INVALID_SIGNATURE"],
    ["garbage header", provider.send(url(), raw, { signature: "v1=abc" }), "INVALID_SIGNATURE"],
    ["wrong secret", provider.send(url(), raw, { signature: provider.sign(raw, now, "x".repeat(40)) }), "INVALID_SIGNATURE"],
    // Same JSON value, different bytes: one extra space. The MAC covers bytes, not parsed data.
    ["altered raw bytes", provider.send(url(), Buffer.from(raw.toString().replace(":", ": ")), { signature: provider.sign(raw, now) }), "INVALID_SIGNATURE"],
    ["timestamp swapped", provider.send(url(), raw, { signature: provider.sign(raw, now - 1000).replace(/t=\d+/, `t=${now}`) }), "INVALID_SIGNATURE"],
    ["expired", provider.send(url(), raw, { timestampSec: now - 301 }), "STALE_SIGNATURE"],
    ["future skew", provider.send(url(), raw, { timestampSec: now + 305 }), "STALE_SIGNATURE"], // margin: the server clock may tick into the next second
  ];
  for (const [name, pending, code] of cases) {
    const r = await pending;
    assert.equal(r.status, 401, name);
    assert.equal(((await r.json()) as { code: string }).code, code, name);
  }
  assert.equal(await inboxCount(), 0);
});

test("the signature is checked over the raw bytes: unusual but signed whitespace is accepted as sent", async () => {
  const p = await newPayment();
  const raw = `{ "id" : "evt_ws_1",\n  "type":"payment.succeeded", "data": ${JSON.stringify(p)} }`;
  assert.equal((await provider.send(url(), raw)).status, 200);
});

test("authenticated but malformed bodies are 400/422; size and media type are bounded first", async () => {
  const p = await newPayment();
  assert.equal((await provider.send(url(), "{nope")).status, 400);
  assert.equal((await provider.send(url(), JSON.stringify({ id: "no-prefix", type: "payment.succeeded", data: p }))).status, 422);
  assert.equal((await provider.send(url(), JSON.stringify({ id: "evt_x1", type: "payment.succeeded", data: { ...p, amount: -5 } }))).status, 422);
  assert.equal((await provider.send(url(), JSON.stringify({ id: "evt_x2", type: "payment.succeeded", data: { ...p, booking_id: "1" } }))).status, 422);
  const big = JSON.stringify({ id: "evt_big", type: "noise.big", data: "x".repeat(MAX_WEBHOOK_BYTES) });
  assert.equal((await provider.send(url(), big)).status, 413);
  const r = await fetch(url(), { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(r.status, 415);
  assert.equal(await inboxCount(), 0);
});

test("secret rotation: the previous secret is accepted alongside the current one; others are not", async () => {
  const OLD = "old-synthetic-secret-0123456789abcdefghij";
  const target = await listen(createMockPayReceiver({ pool, secrets: [SECRET, OLD], toleranceSec: 300 }));
  const p = await newPayment();
  const old = new MockPayProvider(OLD);
  assert.equal((await old.send(target, JSON.stringify(old.event("payment.succeeded", p, "evt_rot_1")))).status, 200);
  assert.equal((await new MockPayProvider("z".repeat(40)).send(target, JSON.stringify(old.event("payment.succeeded", p, "evt_rot_2")))).status, 401);
  const unconfigured = await listen(createMockPayReceiver({ pool, secrets: [], toleranceSec: 300 }));
  assert.equal((await provider.send(unconfigured, "{}")).status, 503);
});

test("failure BEFORE acceptance: no 2xx and no row, the provider's retry then succeeds", async () => {
  const faults: ReceiverFaults = { beforeInsert: async () => { throw new Error("db write failed"); } };
  const target = await listen(createMockPayReceiver({ pool, secrets: [SECRET], toleranceSec: 300, faults }));
  const body = JSON.stringify(provider.event("payment.succeeded", await newPayment(), "evt_pre_1"));
  const r = await provider.send(target, body);
  assert.ok(r.status >= 500);
  assert.equal(await inboxCount(), 0);
  delete faults.beforeInsert;
  assert.equal((await provider.send(target, body)).status, 200);
});

test("failure AFTER the inbox commit but before the response: the retry is a safe duplicate, applied once", async () => {
  const faults: ReceiverFaults = { afterInsert: async () => { throw new Error("crash before response"); } };
  const target = await listen(createMockPayReceiver({ pool, secrets: [SECRET], toleranceSec: 300, faults }));
  const p = await newPayment();
  const body = JSON.stringify(provider.event("payment.succeeded", p, "evt_post_1"));
  assert.ok((await provider.send(target, body)).status >= 500, "provider saw no acknowledgement");
  delete faults.afterInsert;
  assert.deepEqual(await (await provider.send(target, body)).json(), { received: true, duplicate: true });
  await new InboxProcessor(pool).drain();
  assert.equal(await payStatus(p.payment_id), "paid");
  assert.equal(await inboxCount(), 1);
});

// ---------------------------------------------------------------- inbound: processing

test("the same event, concurrently through two instances and processed by two workers, has ONE effect", async () => {
  const [poolA, poolB] = [newPool(), newPool()];
  const a = await listen(createMockPayReceiver({ pool: poolA, secrets: [SECRET], toleranceSec: 300 }));
  const b = await listen(createMockPayReceiver({ pool: poolB, secrets: [SECRET], toleranceSec: 300 }));
  const p = await newPayment();
  const body = JSON.stringify(provider.event("payment.succeeded", p, "evt_conc_1"));
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => provider.send(i % 2 ? a : b, body)));
  assert.ok(rs.every((r) => r.status === 200));
  const dup = await Promise.all(rs.map(async (r) => ((await r.json()) as { duplicate: boolean }).duplicate));
  assert.equal(dup.filter((d) => !d).length, 1, "exactly one delivery created the row");
  const handled = await Promise.all([new InboxProcessor(poolA).drain(), new InboxProcessor(poolB).drain()]);
  assert.equal(handled[0] + handled[1], 1);
  assert.deepEqual(await inboxRow("evt_conc_1"), { status: "processed", outcome: "applied", attempts: 1 });
  assert.equal(await payStatus(p.payment_id), "paid");
});

test("DISTINCT event ids for the same logical payment cannot confirm it twice (payment-row invariant)", async () => {
  const p = await newPayment();
  for (let i = 0; i < 6; i++) assert.equal((await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", p, `evt_dist_${i}`)))).status, 200);
  await Promise.all([new InboxProcessor(newPool()).drain(), new InboxProcessor(newPool()).drain(), new InboxProcessor(pool).drain()]);
  const outcomes = (await pool.query<{ outcome: string }>("SELECT outcome FROM webhook_inbox ORDER BY event_id")).rows.map((r) => r.outcome);
  assert.equal(outcomes.filter((o) => o === "applied").length, 1);
  assert.equal(outcomes.filter((o) => o === "no-op").length, 5);
  const seats = (await pool.query<{ seats: number }>("SELECT seats FROM events WHERE id = 1")).rows[0]!.seats;
  assert.equal(seats, 1000 - 1, "payment processing never touches inventory (only the booking took a seat)");
});

test("unknown or mismatched payment references are quarantined without any business effect", async () => {
  const p = await newPayment(50_000);
  const ghost = { ...p, payment_id: "pay_doesnotexist" };
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", ghost, "evt_q_unknown")));
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", { ...p, amount: 1 }, "evt_q_amount")));
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", { ...p, currency: "USD" }, "evt_q_cur")));
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", { ...p, booking_id: p.booking_id + 999 }, "evt_q_booking")));
  await provider.send(url(), JSON.stringify({ id: "evt_q_type", type: "customer.updated", data: {} }));
  await new InboxProcessor(pool).drain();
  assert.equal((await inboxRow("evt_q_unknown"))?.outcome, "unknown-payment");
  for (const id of ["evt_q_amount", "evt_q_cur", "evt_q_booking"]) assert.deepEqual(await inboxRow(id), { status: "quarantined", outcome: "mismatch", attempts: 1 });
  assert.deepEqual(await inboxRow("evt_q_type"), { status: "processed", outcome: "ignored", attempts: 1 });
  assert.equal(await payStatus(p.payment_id), "pending");
});

test("a failure inside the worker transaction rolls back BOTH effect and status; a restarted worker recovers it", async () => {
  const p = await newPayment();
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", p, "evt_tx_1")));
  const crashing = new InboxProcessor(pool, { baseDelayMs: 0, faults: { beforeCommit: async () => { throw new Error("worker died"); } } });
  await crashing.processOne();
  assert.equal(await payStatus(p.payment_id), "pending", "the business update was rolled back");
  assert.deepEqual(await inboxRow("evt_tx_1"), { status: "pending", outcome: null, attempts: 1 });
  await new InboxProcessor(newPool()).drain(); // "after restart": a fresh worker, fresh connections
  assert.equal(await payStatus(p.payment_id), "paid");
  assert.equal((await inboxRow("evt_tx_1"))?.status, "processed");
});

test("ordering: a stale success after a refund never regresses the terminal state", async () => {
  const p = await newPayment();
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", p, "evt_o_paid")));
  await new InboxProcessor(pool).drain();
  await provider.send(url(), JSON.stringify(provider.event("payment.refunded", p, "evt_o_refund")));
  await new InboxProcessor(pool).drain();
  await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", p, "evt_o_late_paid"))); // delayed duplicate-ish
  await new InboxProcessor(pool).drain();
  assert.equal(await payStatus(p.payment_id), "refunded");
  assert.equal((await inboxRow("evt_o_late_paid"))?.outcome, "no-op");
});

test("ordering: a refund that overtakes the success is reconciled from the provider, or deferred then quarantined", async () => {
  // With an authoritative lookup: the provider says "refunded", so apply it; the late success is a no-op.
  const p = await newPayment();
  const mock = new MockPayProvider(SECRET);
  const paid = mock.event("payment.succeeded", p, "evt_r_paid");
  await provider.send(url(), JSON.stringify(mock.event("payment.refunded", p, "evt_r_refund")));
  await new InboxProcessor(pool, { lookup: mock.lookup }).drain();
  assert.equal((await inboxRow("evt_r_refund"))?.outcome, "applied-reconciled");
  await provider.send(url(), JSON.stringify(paid));
  await new InboxProcessor(pool, { lookup: mock.lookup }).drain();
  assert.equal((await inboxRow("evt_r_paid"))?.outcome, "no-op");
  assert.equal(await payStatus(p.payment_id), "refunded");

  // Without a lookup: defer with backoff (no guess), then quarantine for manual reconciliation.
  const q = await newPayment();
  await provider.send(url(), JSON.stringify(provider.event("payment.refunded", q, "evt_r2_refund")));
  let now = Date.now();
  const w = new InboxProcessor(pool, { maxAttempts: 3, baseDelayMs: 1_000, now: () => now });
  await w.drain();
  assert.deepEqual(await inboxRow("evt_r2_refund"), { status: "pending", outcome: null, attempts: 1 });
  assert.equal(await w.drain(), 0, "not due yet: backoff");
  for (let i = 0; i < 2; i++) {
    now += 60_000;
    await w.drain();
  }
  assert.deepEqual(await inboxRow("evt_r2_refund"), { status: "quarantined", outcome: "needs-reconciliation", attempts: 3 });
  assert.equal(await payStatus(q.payment_id), "pending");
});

// ---------------------------------------------------------------- outbound: outbox + deliveries

interface Received { eventId: string; signatureOk: boolean; attempt: string }
function subscriber(secretOf: () => string, behave: (n: number) => number | "hang" = () => 200) {
  const received: Received[] = [];
  const effects = new Set<string>(); // the subscriber's own dedup on the stable event id
  let n = 0;
  const start = listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const sig = req.headers["x-eventhub-signature"] as string | undefined;
    const eventId = req.headers["x-eventhub-event-id"] as string;
    const ok = verify(sig, raw, [secretOf()], Math.floor(Date.now() / 1000), 300).ok;
    received.push({ eventId, signatureOk: ok, attempt: req.headers["x-eventhub-attempt"] as string });
    const action = behave(++n);
    if (action === "hang") return; // never answers
    if (action >= 200 && action < 300 && ok) effects.add(eventId);
    res.writeHead(action, action >= 300 && action < 400 ? { Location: "http://127.0.0.1:1/elsewhere" } : {});
    res.end();
  });
  return { received, effects, start };
}
function dispatcher(transport: Transport = createHttpTransport({ policy: FIXTURE, timeoutMs: 1_000 }), extra: Partial<ConstructorParameters<typeof WebhookDispatcher>[1]> = {}) {
  return new WebhookDispatcher(pool, { policy: FIXTURE, transport, baseDelayMs: 1_000, random: () => 0.5, ...extra });
}
const deliveries = async () =>
  (await pool.query<{ subscription_id: number; status: string; attempts: number; last_error: string | null }>("SELECT subscription_id, status, attempts, last_error FROM webhook_deliveries ORDER BY subscription_id")).rows;

test("a rolled-back booking writes no outbox event; a committed one always does (same transaction)", async () => {
  const before = Number((await pool.query("SELECT count(*) FROM outbox_events")).rows[0].count);
  const failing = new PgBookingRepository(pool, { afterDecrement: async () => { throw new Error("boom"); } });
  await assert.rejects(failing.book(1, attendee.id, 1));
  assert.equal(Number((await pool.query("SELECT count(*) FROM outbox_events")).rows[0].count), before);
  const id = await bookingId();
  const ev = await pool.query("SELECT event_type, owner_id, payload FROM outbox_events WHERE booking_id = $1", [id]);
  assert.deepEqual(ev.rows, [{ event_type: "booking.created", owner_id: organizerId, payload: { booking_id: id, event_id: 1, quantity: 1 } }]);
});

test("two subscribers: one succeeds at once, the other fails transiently and ONLY it is retried, then delivered", async () => {
  let secretA = "", secretB = "";
  const A = subscriber(() => secretA);
  const B = subscriber(() => secretB, (n) => (n === 1 ? 503 : 200));
  const [ua, ub] = await Promise.all([A.start, B.start]);
  secretA = (await createSubscription(pool, { ownerId: organizerId, url: `${ua}/hooks`, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  secretB = (await createSubscription(pool, { ownerId: organizerId, url: `${ub}/hooks?token=hidden`, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  const stranger = await userToken(srv.base, "organizer"); // another organizer's subscription must not receive this event
  await createSubscription(pool, { ownerId: stranger.id, url: `${ua}/other`, eventTypes: ["booking.created"], policy: FIXTURE });
  await bookingId();

  let now = Date.now();
  const d = dispatcher(undefined, { now: () => now });
  assert.equal(await d.materialize(), 1);
  assert.equal(await d.materialize(), 0, "materialized once");
  assert.deepEqual(await d.deliverDue(), { delivered: 1, retry: 1, failed: 0, cancelled: 0, "lease-lost": 0 });
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retry: 0, failed: 0, cancelled: 0, "lease-lost": 0 }, "B is backing off");
  now += 60_000;
  assert.deepEqual(await d.deliverDue(), { delivered: 1, retry: 0, failed: 0, cancelled: 0, "lease-lost": 0 });
  assert.equal(A.received.length, 1, "A was never re-sent");
  assert.deepEqual(B.received.map((r) => r.attempt), ["1", "2"]);
  assert.ok([...A.received, ...B.received].every((r) => r.signatureOk && r.eventId === A.received[0]!.eventId));
  assert.deepEqual((await deliveries()).map((x) => [x.status, x.attempts]), [["delivered", 1], ["delivered", 2]]);
  const attempts = await pool.query("SELECT attempt, http_status, error FROM webhook_attempts ORDER BY id");
  assert.deepEqual(attempts.rows.map((r) => r.http_status).sort(), [200, 200, 503]);
});

test("interrupted dispatch: a send whose result was never recorded is re-sent after the lease; the subscriber dedupes", async () => {
  let secret = "";
  const S = subscriber(() => secret);
  const u = await S.start;
  secret = (await createSubscription(pool, { ownerId: organizerId, url: u, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  await bookingId();
  let now = Date.now();
  const real = createHttpTransport({ policy: FIXTURE, timeoutMs: 1_000 });
  // The request reaches the subscriber, then the dispatcher "dies" before it can record the result.
  const dying: Transport = async (...args) => { await real(...args); throw new Error("process killed"); };
  const d1 = dispatcher(dying, { now: () => now, leaseMs: 10_000 });
  await d1.materialize();
  await assert.rejects(d1.deliverDue());
  assert.equal((await deliveries())[0]!.status, "processing", "claimed, outcome unknown");
  assert.equal((await dispatcher(undefined, { now: () => now }).deliverDue()).delivered, 0, "a live lease is not stolen");
  now += 11_000;
  assert.equal((await dispatcher(undefined, { now: () => now }).deliverDue()).delivered, 1);
  assert.equal(S.received.length, 2, "at-least-once: delivered twice");
  assert.equal(S.effects.size, 1, "one subscriber-side effect (dedup on X-EventHub-Event-Id)");
});

test("committed booking, dispatcher down: the pending outbox event is delivered once a dispatcher starts", async () => {
  let secret = "";
  const S = subscriber(() => secret);
  secret = (await createSubscription(pool, { ownerId: organizerId, url: await S.start, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  await bookingId();
  await bookingId();
  assert.equal(Number((await pool.query("SELECT count(*) FROM outbox_events WHERE materialized_at IS NULL")).rows[0].count), 2);
  const d = dispatcher();
  await d.materialize();
  assert.equal((await d.deliverDue()).delivered, 2);
  assert.equal(S.effects.size, 2);
});

test("permanent failures are terminal at once; transient ones stop after the attempt budget", async () => {
  let s1 = "", s2 = "", s3 = "";
  const gone = subscriber(() => s1, () => 410);
  const redirect = subscriber(() => s2, () => 302);
  const flaky = subscriber(() => s3, () => 500);
  s1 = (await createSubscription(pool, { ownerId: organizerId, url: await gone.start, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  s2 = (await createSubscription(pool, { ownerId: organizerId, url: await redirect.start, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  s3 = (await createSubscription(pool, { ownerId: organizerId, url: await flaky.start, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  await bookingId();
  let now = Date.now();
  const d = dispatcher(undefined, { now: () => now, maxAttempts: 3 });
  await d.materialize();
  for (let i = 0; i < 5; i++) {
    await d.deliverDue();
    now += 10 * 60_000;
  }
  assert.deepEqual((await deliveries()).map((x) => [x.status, x.attempts, x.last_error]), [
    ["failed", 1, "rejected"],
    ["failed", 1, "redirect-not-followed"],
    ["failed", 3, "http-500;attempts-exhausted"],
  ]);
  assert.equal(redirect.received.length, 1, "the Location target was never contacted");
});

test("a hanging subscriber times out and is retried without delaying the healthy one", async () => {
  let s1 = "", s2 = "";
  const slow = subscriber(() => s1, () => "hang");
  const fast = subscriber(() => s2);
  s1 = (await createSubscription(pool, { ownerId: organizerId, url: await slow.start, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  s2 = (await createSubscription(pool, { ownerId: organizerId, url: await fast.start, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
  await bookingId();
  const d = dispatcher(createHttpTransport({ policy: FIXTURE, timeoutMs: 300 }));
  await d.materialize();
  const t0 = Date.now();
  const out = await d.deliverDue();
  assert.ok(Date.now() - t0 < 2_000, "bounded by the timeout");
  assert.deepEqual([out.delivered, out.retry], [1, 1]);
  assert.equal((await deliveries())[0]!.last_error, "timeout");
});

test("a disabled subscription's pending delivery is cancelled, not sent", async () => {
  const S = subscriber(() => "");
  const sub = await createSubscription(pool, { ownerId: organizerId, url: await S.start, eventTypes: ["booking.created"], policy: FIXTURE });
  assert.ok(sub.ok);
  await bookingId();
  const d = dispatcher();
  await d.materialize();
  await pool.query("UPDATE webhook_subscriptions SET enabled = false WHERE id = $1", [sub.id]);
  assert.equal((await d.deliverDue()).cancelled, 1);
  assert.equal(S.received.length, 0);
});

test("backoff is exponential, capped, fully jittered (deterministic here) and honors Retry-After", () => {
  const d = dispatcher(undefined, { baseDelayMs: 1_000, maxDelayMs: 10_000, random: () => 0.5 });
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((a) => d.backoffMs(a)), [500, 1_000, 2_000, 4_000, 5_000, 5_000]);
  assert.equal(d.backoffMs(1, 7), 7_000);
  assert.equal(d.backoffMs(1, 3_600), 10_000, "Retry-After cannot exceed the cap");
  const zero = dispatcher(undefined, { random: () => 0 });
  assert.equal(zero.backoffMs(5), 0, "full jitter spreads retries down to 0");
});

// ---------------------------------------------------------------- outbound: destination policy (SSRF)

test("production policy rejects unsafe destinations at the URL level", () => {
  for (const bad of [
    "http://example.com/hook", "https://127.0.0.1/x", "https://10.0.0.5/x", "https://169.254.169.254/latest/meta-data",
    "https://[::1]/x", "https://[::ffff:127.0.0.1]/x", "https://[::ffff:a9fe:a9fe]/x", "https://[fd00::1]/x", "https://[fe80::1]/x",
    "https://192.168.1.10/x", "https://100.64.0.1/x", "https://0.0.0.0/x", "https://localhost/x", "https://user:pw@example.com/x",
    "ftp://example.com/x", "not a url",
  ]) assert.equal(checkUrl(bad, PRODUCTION_POLICY).ok, false, bad);
  assert.equal(checkUrl("https://hooks.example.com/eventhub?v=1", PRODUCTION_POLICY).ok, true);
  assert.equal(checkUrl("https://93.184.215.14/x", PRODUCTION_POLICY).ok, true);
  // The fixture policy opens loopback ONLY.
  assert.equal(checkUrl("http://127.0.0.1:9/x", FIXTURE).ok, true);
  assert.equal(isBlockedAddress("10.1.2.3", FIXTURE), true);
  assert.equal(isBlockedAddress("169.254.169.254", FIXTURE), true);
  assert.equal(isBlockedAddress("::ffff:192.168.0.1", FIXTURE), true);
  assert.equal(isBlockedAddress("::7f00:1", PRODUCTION_POLICY), true, "deprecated IPv4-compatible IPv6 (::/96)");
  assert.equal(isBlockedAddress("2606:4700::1111", PRODUCTION_POLICY), false, "a public IPv6 address is allowed");
});

test("the address actually dialed is checked: DNS answers pointing inside are refused (rebinding included)", async () => {
  const S = subscriber(() => "");
  const port = new URL(await S.start).port;
  const resolver = async (host: string) =>
    host === "rebind.test" ? [{ address: "127.0.0.1", family: 4 }]
      : host === "mixed.test" ? [{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.7", family: 4 }]
      : [{ address: "192.168.1.1", family: 4 }];
  const body = Buffer.from("{}");
  // Production policy: a public-looking name that resolves to loopback is blocked at connect time.
  const prod = createHttpTransport({ policy: { allowLoopbackHttp: false }, timeoutMs: 1_000, resolver });
  assert.deepEqual(await prod(`https://rebind.test:${port}/x`, body, {}), { kind: "error", error: "blocked" });
  assert.deepEqual(await prod(`https://mixed.test/x`, body, {}), { kind: "error", error: "blocked" });
  // Even the fixture policy never reaches a private network address through DNS.
  const fixture = createHttpTransport({ policy: FIXTURE, timeoutMs: 1_000, resolver });
  assert.deepEqual(await fixture(`http://private.test:${port}/x`, body, {}), { kind: "error", error: "blocked" });
  assert.deepEqual(await prod(`http://127.0.0.1:${port}/x`, body, {}), { kind: "error", error: "blocked" });
  assert.equal(S.received.length, 0, "nothing was ever sent");
  const rejected = await createSubscription(pool, { ownerId: organizerId, url: "https://169.254.169.254/", eventTypes: ["booking.created"], policy: PRODUCTION_POLICY });
  assert.deepEqual(rejected, { ok: false, reason: "blocked-address" });
});

test("a stored subscription that violates the CURRENT policy is failed as destination-blocked, never sent", async () => {
  const S = subscriber(() => "");
  await createSubscription(pool, { ownerId: organizerId, url: await S.start, eventTypes: ["booking.created"], policy: FIXTURE });
  await bookingId();
  const d = new WebhookDispatcher(pool, { policy: PRODUCTION_POLICY, transport: createHttpTransport({ policy: PRODUCTION_POLICY, timeoutMs: 500 }) });
  await d.materialize();
  assert.equal((await d.deliverDue()).failed, 1);
  assert.equal((await deliveries())[0]!.last_error, "destination-blocked");
  assert.equal(S.received.length, 0);
});

// ---------------------------------------------------------------- operations

test("logs carry ids, host and outcome only: never the secret, the URL path/query or the payload", async () => {
  const lines: string[] = [];
  const prev = logSink.write;
  logSink.write = (l) => lines.push(l);
  try {
    let secret = "";
    const S = subscriber(() => secret);
    secret = (await createSubscription(pool, { ownerId: organizerId, url: `${await S.start}/p/sensitive-path?token=leak-me`, eventTypes: ["booking.created"], policy: FIXTURE }) as { secret: string }).secret;
    await bookingId();
    const d = dispatcher();
    await d.materialize();
    await d.deliverDue();
    const p = await newPayment();
    await provider.send(url(), JSON.stringify(provider.event("payment.succeeded", p, "evt_log_1")));
    await provider.send(url(), "{}", { signature: null });
    await new InboxProcessor(pool).drain();
    const all = lines.join("\n");
    assert.ok(all.includes("webhook.delivery") && all.includes("webhook.accepted") && all.includes("webhook.rejected"));
    for (const leak of [secret, SECRET, "sensitive-path", "leak-me", p.payment_id]) assert.ok(!all.includes(leak), `leaked ${leak}`);
  } finally {
    logSink.write = prev;
  }
});

test("config: secret length, rotation pairing and the fixture flag are validated; production refuses the flag", () => {
  const base = { MOCKPAY_WEBHOOK_SECRET: "s".repeat(32) };
  assert.deepEqual(parseWebhookConfig(base).mockPaySecrets, ["s".repeat(32)]);
  assert.deepEqual(parseWebhookConfig({}).mockPaySecrets, []);
  assert.throws(() => parseWebhookConfig({ MOCKPAY_WEBHOOK_SECRET: "short" }), ConfigError);
  assert.throws(() => parseWebhookConfig({ MOCKPAY_WEBHOOK_SECRET_PREVIOUS: "p".repeat(32) }), ConfigError);
  assert.equal(parseWebhookConfig({ ...base, WEBHOOK_ALLOW_LOOPBACK_HTTP: "1" }).allowLoopbackHttp, true);
  assert.throws(() => parseWebhookConfig({ ...base, APP_ENV: "production", WEBHOOK_ALLOW_LOOPBACK_HTTP: "1" }), /must be 0 when APP_ENV=production/);
  assert.throws(() => parseWebhookConfig({ ...base, WEBHOOK_TOLERANCE_SECONDS: "5" }), ConfigError);
});

test("a row received earlier in the same millisecond is due (microsecond column vs millisecond clock)", async () => {
  // DEFAULT now() stores microseconds; the processor's clock has millisecond resolution (lecture 31 CI finding).
  await pool.query(
    `INSERT INTO webhook_inbox (provider, event_id, event_type, payload, next_attempt_at)
     VALUES ('mockpay', 'evt_same_ms', 'account.updated', '{}', '2026-01-01T00:00:00.000500Z')`,
  );
  const claimed = await new InboxProcessor(pool, { now: () => Date.parse("2026-01-01T00:00:00.000Z") }).processOne();
  assert.equal(claimed, true);
  assert.equal((await inboxRow("evt_same_ms"))?.status, "processed");
});
