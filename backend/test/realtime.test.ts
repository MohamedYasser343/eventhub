import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request } from "node:http";
import type { ClientRequest } from "node:http";
import test, { describe } from "node:test";
import { pool } from "../src/db/pool.ts";
import { inventoryHub } from "../src/server.ts";
import { InventoryHub } from "../src/realtime/hub.ts";
import type { Broker, InventorySource, InventoryState } from "../src/realtime/hub.ts";
import { PgInventorySource } from "../src/realtime/pg-source.ts";
import { RedisBroker } from "../src/realtime/redis-broker.ts";
import { PgBookingRepository } from "../src/modules/bookings/repository.ts";
import { BookingService } from "../src/modules/bookings/service.ts";
import { parseRealtimeConfig } from "../src/config.ts";
import { resetEvents } from "./db.ts";
import { useServer } from "./helpers.ts";
import { auth } from "../src/server.ts";

// Lecture 26: live seat counts (SSE). Logic tests use fakes for the socket/source/broker so every ordering
// problem is deterministic; the HTTP tests then prove the same behaviour through the real server and PostgreSQL.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await sleep(10);
  }
};
const st = (eventId: number, seats: number, version: number): InventoryState => ({ eventId, seats, version });

// One server (and one pool) for the whole file: useServer() ends the pool in its `after`.
const ctx = useServer();

// ---------- fakes ----------
class FakeRes extends EventEmitter {
  chunks: string[] = [];
  status = 0;
  writableEnded = false;
  destroyed = false;
  full = false; // next write() reports a full buffer
  socket = { setNoDelay: () => {} };
  writeHead(s: number) { this.status = s; return this; }
  write(c: string) { this.chunks.push(c); return !this.full; }
  end() { this.writableEnded = true; this.emit("close"); }
  destroy() { this.destroyed = true; this.emit("close"); }
  drain() { this.full = false; this.emit("drain"); }
  get events(): { event: string; data: { availableTickets: number; version: number; eventId: number } }[] {
    return this.chunks.join("").split("\n\n").filter((b) => b.includes("event:")).map((b) => {
      const ev = /event: (.+)/.exec(b)![1]!;
      return { event: ev, data: JSON.parse(/data: (.+)/.exec(b)![1]!) };
    });
  }
  get versions(): number[] { return this.events.map((e) => e.data.version); }
}
const asRes = (r: FakeRes) => r as unknown as import("node:http").ServerResponse;
class FakeSource implements InventorySource {
  rows = new Map<number, InventoryState>();
  fail = false;
  gate: Promise<void> | undefined; // lets a test hold a read open
  reads = 0;
  async read(ids: number[]) {
    this.reads++;
    const snapshot = ids.map((i) => this.rows.get(i)).filter((x): x is InventoryState => x !== undefined).map((x) => ({ ...x })); // state AT read time
    if (this.gate) await this.gate;
    if (this.fail) throw new Error("db down");
    return snapshot;
  }
}
class FakeBroker implements Broker {
  h!: Parameters<Broker["start"]>[0];
  failPublish = false;
  published: InventoryState[] = [];
  peers: FakeBroker[] = [];
  start(h: Parameters<Broker["start"]>[0]) { this.h = h; }
  async publish(s: InventoryState) {
    if (this.failPublish) throw new Error("redis down");
    this.published.push(s);
    for (const p of this.peers) p.h.onMessage(s);
  }
  async close() {}
}
const OPTS = { refreshMs: 3_600_000, heartbeatMs: 3_600_000, stallTimeoutMs: 3_600_000, maxStreams: 100, maxStreamsPerAddress: 100 };
const mkHub = (source: InventorySource, broker?: Broker, o: Partial<typeof OPTS> & { now?: () => number } = {}) => new InventoryHub(source, broker, { ...OPTS, ...o });

describe("hub: ordering and recovery (fakes)", () => {
  test("snapshot first, then newer states; late and duplicate notifications never roll a client back", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 10, 5));
    const hub = mkHub(src);
    const res = new FakeRes();
    assert.equal(await hub.subscribe(1, "a", asRes(res)), "ok");
    assert.deepEqual(res.events.map((e) => e.event), ["tickets.snapshot"]);
    hub.publish(st(1, 8, 7));
    hub.publish(st(1, 9, 6)); // late: older than 7
    hub.publish(st(1, 8, 7)); // duplicate
    hub.publish(st(1, 4, 5)); // older than the snapshot
    assert.deepEqual(res.versions, [5, 7]);
    assert.equal(res.events.at(-1)!.data.availableTickets, 8);
    await hub.close();
  });

  test("a commit that lands WHILE the snapshot is being read is not lost (subscribe-before-snapshot)", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 10, 1));
    let release!: () => void;
    src.gate = new Promise((r) => (release = r)); // the read captured version 1, then stalls
    const hub = mkHub(src);
    const res = new FakeRes();
    const sub = hub.subscribe(1, "a", asRes(res));
    await sleep(20);
    hub.publish(st(1, 9, 2)); // commit + notification during the read
    hub.publish(st(1, 8, 3));
    release();
    await sub;
    assert.deepEqual(res.versions, [1, 3], "snapshot, then ONLY the newest pending state");
    await hub.close();
  });

  test("unknown event: 404 result, nothing registered; database error propagates and leaves no client behind", async () => {
    const src = new FakeSource();
    const hub = mkHub(src);
    const res = new FakeRes();
    assert.equal(await hub.subscribe(9, "a", asRes(res)), "not-found");
    assert.equal(hub.streams, 0);
    assert.equal(res.status, 0, "no headers were written, the controller can still answer 404");
    assert.equal(res.destroyed, false, "the response is left intact for the 404");
    src.fail = true;
    src.rows.set(1, st(1, 1, 1));
    await assert.rejects(hub.subscribe(1, "a", asRes(new FakeRes())));
    assert.equal(hub.streams, 0);
    await hub.close();
  });

  test("lost notification (publish failure after commit) is healed by reconciliation; booking path never sees the error", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 10, 1));
    const broker = new FakeBroker();
    broker.failPublish = true;
    const hub = mkHub(src, broker, { refreshMs: 60 });
    const res = new FakeRes();
    await hub.subscribe(1, "a", asRes(res));
    src.rows.set(1, st(1, 7, 4)); // committed in the database, but this instance never hears about it
    await until(() => res.versions.includes(4));
    assert.deepEqual(res.versions, [1, 4]);
    // publish() itself neither throws nor rejects, even with the broker down:
    assert.doesNotThrow(() => hub.publish(st(1, 6, 5)));
    await until(() => hub.stats.publishFailed >= 1);
    await hub.close();
  });

  test("a failing authoritative read keeps clients on their last state and retries on the next tick", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 10, 1));
    const hub = mkHub(src, undefined, { refreshMs: 50 });
    const res = new FakeRes();
    await hub.subscribe(1, "a", asRes(res));
    src.fail = true;
    src.rows.set(1, st(1, 5, 2));
    await until(() => hub.stats.reconcileFailed >= 2);
    assert.deepEqual(res.versions, [1]);
    src.fail = false;
    await until(() => res.versions.includes(2));
    await hub.close();
  });

  test("broker 'ready' after an outage triggers an immediate reconcile; degraded state is flagged", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 10, 1));
    const broker = new FakeBroker();
    const hub = mkHub(src, broker); // refresh effectively never
    const res = new FakeRes();
    await hub.subscribe(1, "a", asRes(res));
    broker.h.onDegraded();
    assert.equal(hub.isDegraded, true);
    src.rows.set(1, st(1, 3, 9)); // changed while the subscription was down
    broker.h.onReady();
    await until(() => res.versions.includes(9));
    assert.equal(hub.isDegraded, false);
    await hub.close();
  });

  test("two instances: publish on A reaches B's client through the broker; WITHOUT a broker B never hears it", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 10, 1));
    const [ba, bb] = [new FakeBroker(), new FakeBroker()];
    ba.peers = [bb];
    bb.peers = [ba];
    const a = mkHub(src, ba);
    const b = mkHub(src, bb);
    const lonelyB = mkHub(src); // an in-process emitter only: the failure the lecture warns about
    const [ra, rb, rl] = [new FakeRes(), new FakeRes(), new FakeRes()];
    await a.subscribe(1, "x", asRes(ra));
    await b.subscribe(1, "x", asRes(rb));
    await lonelyB.subscribe(1, "x", asRes(rl));
    a.publish(st(1, 9, 2)); // the booking request landed on A
    assert.deepEqual(ra.versions, [1, 2]);
    assert.deepEqual(rb.versions, [1, 2]);
    assert.deepEqual(rl.versions, [1], "local-only delivery cannot reach another process");
    await Promise.all([a.close(), b.close(), lonelyB.close()]);
  });

  test("slow reader: write() backpressure keeps ONLY the newest state; drain flushes it; no unbounded buffering", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 100, 1));
    const hub = mkHub(src);
    const res = new FakeRes();
    await hub.subscribe(1, "a", asRes(res));
    res.full = true;
    hub.publish(st(1, 99, 2)); // written, buffer now full
    for (let v = 3; v <= 1000; v++) hub.publish(st(1, 100 - v, v));
    assert.deepEqual(res.versions, [1, 2], "nothing is written while blocked");
    res.drain();
    assert.deepEqual(res.versions, [1, 2, 1000], "one coalesced write with the latest state");
    await hub.close();
  });

  test("a client that never drains is disconnected after the stall timeout; heartbeats are not queued behind a full buffer", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 100, 1));
    let now = 1_000;
    const hub = mkHub(src, undefined, { heartbeatMs: 20, stallTimeoutMs: 100, now: () => now });
    const stuck = new FakeRes();
    const fine = new FakeRes();
    await hub.subscribe(1, "a", asRes(stuck));
    await hub.subscribe(1, "b", asRes(fine));
    stuck.full = true;
    hub.publish(st(1, 99, 2));
    const before = stuck.chunks.length;
    await sleep(60);
    assert.equal(stuck.chunks.length, before, "no heartbeat written to a blocked client");
    assert.ok(fine.chunks.some((c) => c === ": ping\n\n"), "healthy client gets heartbeats");
    now += 500;
    await until(() => stuck.destroyed);
    assert.equal(hub.streams, 1);
    assert.equal(hub.stats.slowClosed, 1);
    await hub.close();
  });

  test("connection budgets (total and per address) and cleanup on client abort", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 1, 1));
    const hub = mkHub(src, undefined, { maxStreams: 3, maxStreamsPerAddress: 2 });
    const r = [new FakeRes(), new FakeRes(), new FakeRes(), new FakeRes(), new FakeRes()];
    assert.equal(await hub.subscribe(1, "a", asRes(r[0]!)), "ok");
    assert.equal(await hub.subscribe(1, "a", asRes(r[1]!)), "ok");
    assert.equal(await hub.subscribe(1, "a", asRes(r[2]!)), "capacity", "per-address cap");
    assert.equal(await hub.subscribe(1, "b", asRes(r[3]!)), "ok");
    assert.equal(await hub.subscribe(1, "c", asRes(r[4]!)), "capacity", "global cap");
    r[0]!.emit("close"); // client went away
    assert.equal(hub.streams, 2);
    assert.equal(await hub.subscribe(1, "a", asRes(new FakeRes())), "ok", "budget is released on close");
    await hub.close();
    assert.equal(hub.streams, 0);
  });

  test("deleted event: watchers are told and disconnected on the next reconcile", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 1, 1));
    const hub = mkHub(src);
    const res = new FakeRes();
    await hub.subscribe(1, "a", asRes(res));
    src.rows.delete(1);
    await hub.reconcile();
    assert.ok(res.chunks.join("").includes("tickets.removed"));
    assert.equal(hub.streams, 0);
    await hub.close();
  });

  test("closeStreams ends every stream, refuses new ones, and is idempotent", async () => {
    const src = new FakeSource();
    src.rows.set(1, st(1, 1, 1));
    const hub = mkHub(src);
    const res = new FakeRes();
    await hub.subscribe(1, "a", asRes(res));
    hub.closeStreams();
    hub.closeStreams();
    assert.equal(res.writableEnded, true);
    assert.equal(await hub.subscribe(1, "a", asRes(new FakeRes())), "closing");
    await hub.close();
  });

  test("realtime config: defaults, bounds, whole numbers only", () => {
    assert.deepEqual(parseRealtimeConfig({}), { refreshMs: 15_000, heartbeatMs: 15_000, stallTimeoutMs: 30_000, maxStreams: 1_000, maxStreamsPerAddress: 20 });
    assert.throws(() => parseRealtimeConfig({ INVENTORY_REFRESH_MS: "0" }), /INVENTORY_REFRESH_MS/);
    assert.throws(() => parseRealtimeConfig({ SSE_MAX_STREAMS: "1e3" }), /SSE_MAX_STREAMS/);
    assert.throws(() => parseRealtimeConfig({ SSE_HEARTBEAT_MS: "" }), /SSE_HEARTBEAT_MS/);
  });
});

// ---------- PostgreSQL ----------
describe("database revision", () => {
  test("seats_version bumps on every seat change (any writer) and not on unrelated updates", async () => {
    await resetEvents([{ id: 1, name: "V", seats: 10 }]);
    const v = async () => (await pool.query<{ v: number; s: number }>("SELECT seats_version AS v, seats AS s FROM events WHERE id = 1")).rows[0]!;
    assert.deepEqual(await v(), { v: 0, s: 10 });
    await pool.query("UPDATE events SET seats = seats - 1 WHERE id = 1");
    await pool.query("UPDATE events SET name = 'renamed' WHERE id = 1"); // not a seat change
    await pool.query("UPDATE events SET seats = 9 WHERE id = 1"); // same value: not a change
    assert.deepEqual(await v(), { v: 1, s: 9 });
    await pool.query("UPDATE events SET seats = 50 WHERE id = 1"); // e.g. an organizer edit
    assert.deepEqual(await v(), { v: 2, s: 50 });
  });

  test("a rolled-back booking publishes nothing and changes no stock; a committed one publishes {seats, version} once", async () => {
    await resetEvents([{ id: 1, name: "R", seats: 5 }]);
    const buyer = (await pool.query<{ id: number }>("INSERT INTO users (username, role, password_hash) VALUES ('rt_buyer', 'attendee', 'x') RETURNING id")).rows[0]!.id;
    const seen: InventoryState[] = [];
    const publisher = { publish: (s: InventoryState) => void seen.push(s) };
    const boom = new BookingService(new PgBookingRepository(pool, { afterDecrement: async () => { throw new Error("crash between decrement and insert"); } }), undefined, publisher);
    await assert.rejects(boom.book(buyer, 1, { quantity: 2 }));
    assert.deepEqual(seen, []);
    assert.equal((await pool.query("SELECT seats, seats_version FROM events WHERE id = 1")).rows[0].seats, 5);
    const ok = new BookingService(new PgBookingRepository(pool), undefined, publisher);
    assert.equal((await ok.book(buyer, 1, { quantity: 2 })).ok, true);
    assert.deepEqual(seen, [st(1, 3, 1)]);
    assert.equal((await ok.book(buyer, 1, { quantity: 4 })).ok, false); // sold out: expected outcome
    assert.deepEqual(seen, [st(1, 3, 1)], "a refused booking announces nothing");
  });
});

// ---------- real server: SSE over HTTP, PostgreSQL, Redis ----------
interface Sse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  events: { event: string; id: string; data: Record<string, unknown> }[];
  raw: string;
  ended: Promise<void>;
  close(): void;
}
function openStream(base: string, path: string): Promise<Sse> {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const req: ClientRequest = request({ host: url.hostname, port: url.port, path: url.pathname, headers: { Accept: "text/event-stream" }, agent: false }, (res) => {
      const sse: Sse = { status: res.statusCode ?? 0, headers: res.headers, events: [], raw: "", ended: new Promise((r) => res.on("close", () => r())), close: () => req.destroy() };
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        sse.raw += d;
        sse.events = sse.raw.split("\n\n").filter((b) => b.includes("event:")).map((b) => ({
          event: /event: (.+)/.exec(b)![1]!, id: /id: (.+)/.exec(b)![1]!, data: JSON.parse(/data: (.+)/.exec(b)![1]!) as Record<string, unknown>,
        }));
      });
      res.on("error", () => {});
      resolve(sse);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("GET /api/v1/events/:id/stream", () => {
  const v1 = (p: string) => `${ctx.base}/api/v1${p}`;
  const buyer = async (name: string) => {
    const r = await pool.query<{ id: number }>("INSERT INTO users (username, role, password_hash) VALUES ($1, 'attendee', 'x') RETURNING id", [name]);
    return (await auth.createSession(r.rows[0]!.id)).token;
  };
  const book = (id: number, token: string, quantity = 1) =>
    fetch(v1(`/events/${id}/bookings`), { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ quantity }) });

  test("two clients get the snapshot, then every committed booking, without leaking anything else", async () => {
    await resetEvents([{ id: 1, name: "Live", seats: 10 }, { id: 2, name: "Other", seats: 50 }]);
    const token = await buyer("rt_http_1");
    const a = await openStream(ctx.base, "/api/v1/events/1/stream");
    const b = await openStream(ctx.base, "/api/v1/events/1/stream");
    const other = await openStream(ctx.base, "/api/v1/events/2/stream");
    assert.equal(a.status, 200);
    assert.match(String(a.headers["content-type"]), /^text\/event-stream/);
    assert.match(String(a.headers["cache-control"]), /no-store/);
    assert.equal(a.headers["x-content-type-options"], "nosniff");
    await until(() => a.events.length === 1 && b.events.length === 1 && other.events.length === 1);
    assert.deepEqual(a.events[0]!.data, { type: "tickets.snapshot", eventId: 1, availableTickets: 10, version: 0 });
    assert.equal((await book(1, token, 3)).status, 201);
    assert.equal((await book(1, token, 2)).status, 201);
    await until(() => a.events.length === 3 && b.events.length === 3);
    assert.deepEqual(a.events.map((e) => e.data["availableTickets"]), [10, 7, 5]);
    assert.deepEqual(b.events.map((e) => e.data["version"]), [0, 1, 2]);
    assert.equal(a.events[2]!.event, "tickets.updated");
    assert.equal(a.events[2]!.id, "2", "SSE id is the inventory revision");
    assert.deepEqual(Object.keys(a.events[2]!.data).sort(), ["availableTickets", "eventId", "type", "version"], "no booking/user data");
    assert.equal(other.events.length, 1, "another event's stream is untouched");
    // negative: sold out -> 409, nothing is emitted
    assert.equal((await book(1, token, 10)).status, 409);
    await sleep(150);
    assert.equal(a.events.length, 3);
    [a, b, other].forEach((s) => s.close());
  });

  test("unknown event is 404 JSON (no stream); invalid id never reaches the handler; OPTIONS works", async () => {
    await resetEvents();
    const res = await fetch(v1("/events/999/stream"));
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.equal((await fetch(v1("/events/abc/stream"))).status, 404);
    assert.equal((await fetch(v1("/events/1/stream"), { method: "POST" })).status, 405);
    assert.equal((await fetch(v1("/events/1/stream"), { method: "OPTIONS" })).status, 204);
    assert.equal(inventoryHub.streams, 0);
  });

  test("reconnect after missed bookings starts from the final authoritative state; abort frees the server side", async () => {
    await resetEvents([{ id: 1, name: "Recon", seats: 20 }]);
    const token = await buyer("rt_http_2");
    const first = await openStream(ctx.base, "/api/v1/events/1/stream");
    await until(() => first.events.length === 1);
    assert.equal(inventoryHub.streams, 1);
    first.close();
    await until(() => inventoryHub.streams === 0); // listener/socket cleanup on abort
    for (let i = 0; i < 4; i++) assert.equal((await book(1, token)).status, 201);
    const second = await openStream(ctx.base, "/api/v1/events/1/stream");
    await until(() => second.events.length === 1);
    assert.deepEqual(second.events[0]!.data, { type: "tickets.snapshot", eventId: 1, availableTickets: 16, version: 4 });
    second.close();
    await until(() => inventoryHub.streams === 0);
    assert.equal((await fetch(ctx.base + "/health/ready")).status, 200, "unrelated routes stay healthy");
  });

  test("an edit of seats by an organizer/admin also reaches a live client (via the periodic refresh, version-ordered)", async () => {
    await resetEvents([{ id: 1, name: "Edit", seats: 10 }]);
    const s = await openStream(ctx.base, "/api/v1/events/1/stream");
    await until(() => s.events.length === 1);
    await pool.query("UPDATE events SET seats = 77 WHERE id = 1");
    await inventoryHub.reconcile(); // the timer does this every INVENTORY_REFRESH_MS; called directly to keep the test fast
    await until(() => s.events.length === 2);
    assert.deepEqual(s.events[1]!.data, { type: "tickets.updated", eventId: 1, availableTickets: 77, version: 1 });
    s.close();
  });
});

// ---------- two hubs, one real Redis, one real PostgreSQL ----------
const redisUrl = process.env["REDIS_URL"];
describe("two API instances over real Redis Pub/Sub", { skip: redisUrl ? false : "TEST_REDIS_URL not set" }, () => {
  test("publish on instance A reaches instance B's client via Redis within ms, with the refresh timer far away", async () => {
    await resetEvents([{ id: 1, name: "Two", seats: 10 }]);
    const channel = `eventhub:inventory:test:${process.pid}`;
    const src = new PgInventorySource(pool);
    const mk = () => new InventoryHub(src, new RedisBroker(redisUrl!, channel), OPTS);
    const [a, b] = [mk(), mk()];
    const [ra, rb] = [new FakeRes(), new FakeRes()];
    await a.subscribe(1, "x", asRes(ra));
    await b.subscribe(1, "x", asRes(rb));
    await sleep(300); // let both subscriptions become active
    const t0 = Date.now();
    a.publish(st(1, 9, 1));
    await until(() => rb.versions.includes(1), 2000);
    const latency = Date.now() - t0;
    assert.deepEqual(ra.versions, [0, 1]);
    assert.deepEqual(rb.versions, [0, 1]);
    assert.ok(latency < 1000, `delivery took ${latency} ms`);
    await Promise.all([a.close(), b.close()]);
  });

  test("a subscriber whose Redis connection is closed misses messages, then converges through reconciliation", async () => {
    await resetEvents([{ id: 1, name: "Outage", seats: 10 }]);
    const channel = `eventhub:inventory:test-outage:${process.pid}`;
    const src = new PgInventorySource(pool);
    const broker = new RedisBroker(redisUrl!, channel);
    const b = new InventoryHub(src, broker, { ...OPTS, refreshMs: 200 });
    const rb = new FakeRes();
    await b.subscribe(1, "x", asRes(rb));
    await sleep(300);
    // The database changes while NO notification reaches b (nobody publishes at all: the worst case of a lost message).
    await pool.query("UPDATE events SET seats = 4 WHERE id = 1");
    await until(() => rb.versions.includes(1), 2000);
    assert.equal(rb.events.at(-1)!.data.availableTickets, 4);
    await b.close();
  });
});

// ---------- process level: SIGTERM with an open stream ----------
describe("graceful shutdown with open streams", () => {
  test("SIGTERM ends the open stream, the process exits 0 well inside the deadline", async () => {
    const { spawn } = await import("node:child_process");
    await resetEvents([{ id: 1, name: "Shutdown", seats: 10 }]);
    const port = 30_000 + Math.floor(Math.random() * 20_000);
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { env: { ...process.env, PORT: String(port), SHUTDOWN_TIMEOUT_MS: "5000" }, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.resume();
    let out = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<{ code: number | null; at: number }>((r) => child.on("exit", (code) => r({ code, at: Date.now() })));
    await until(() => out.includes("listening"), 15_000);
    const s = await openStream(`http://127.0.0.1:${port}`, "/api/v1/events/1/stream");
    await until(() => s.events.length === 1);
    const t0 = Date.now();
    child.kill("SIGTERM");
    await s.ended;
    const e = await exited;
    assert.equal(e.code, 0);
    assert.ok(e.at - t0 < 3000, `shutdown took ${e.at - t0} ms`);
    assert.ok(out.includes('"step":"streams-close"'));
  });
});
