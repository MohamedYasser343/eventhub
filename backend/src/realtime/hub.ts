import type { ServerResponse } from "node:http";
import { m } from "../observability/otel.ts";

// Lecture 26: live seat counts over Server-Sent Events (ADR-025).
//
// Truth lives in PostgreSQL (events.seats + events.seats_version). Everything here is a best-effort,
// latest-state-wins view of it: a notification carries the full state {seats, version}, a client only ever
// moves FORWARD in version, and anything the transport loses is healed by an authoritative re-read.

export interface InventoryState {
  eventId: number;
  seats: number;
  version: number;
}

/** Authoritative reader (PostgreSQL). Returns only the events that exist. */
export interface InventorySource {
  read(eventIds: number[]): Promise<InventoryState[]>;
}

/** Cross-process transport (Redis Pub/Sub). At-most-once: a subscriber that is down misses messages. */
export interface Broker {
  publish(state: InventoryState): Promise<void>;
  /** Wired by the hub: a message arrived / the subscription (re)became ready (so a gap may exist). */
  start(handlers: { onMessage: (s: InventoryState) => void; onReady: () => void; onDegraded: () => void }): void;
  close(): Promise<void>;
}

export interface HubOptions {
  refreshMs: number;
  heartbeatMs: number;
  stallTimeoutMs: number;
  maxStreams: number;
  maxStreamsPerAddress: number;
  log?: (level: "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
}

export type SubscribeResult = "ok" | "not-found" | "capacity" | "closing";

interface Client {
  res: ServerResponse;
  eventId: number;
  address: string;
  ready: boolean; // snapshot sent
  lastVersion: number; // highest version this client has been shown (-1 = none yet)
  pending: InventoryState | undefined; // at most ONE: the newest state that could not be sent yet
  blockedSince: number | undefined; // set while the socket's buffer is full (write() returned false)
  gone: boolean;
}

const frame = (event: string, s: InventoryState): string =>
  `id: ${s.version}\nevent: ${event}\ndata: ${JSON.stringify({ type: event, eventId: s.eventId, availableTickets: s.seats, version: s.version })}\n\n`;

export class InventoryHub {
  private readonly byEvent = new Map<number, Set<Client>>();
  private readonly perAddress = new Map<string, number>();
  private total = 0;
  private closing = false;
  private closed = false;
  private refreshTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private refreshing = false;
  private degraded = false;
  readonly stats = { published: 0, publishFailed: 0, delivered: 0, reconcileRuns: 0, reconcileFailed: 0, slowClosed: 0, rejected: 0 };

  constructor(
    private readonly source: InventorySource,
    private readonly broker: Broker | undefined,
    private readonly opts: HubOptions,
  ) {
    this.refreshTimer = setInterval(() => void this.reconcile(), opts.refreshMs);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), opts.heartbeatMs);
    this.refreshTimer.unref();
    this.heartbeatTimer.unref();
    broker?.start({
      onMessage: (s) => this.deliver(s),
      onReady: () => {
        if (this.degraded) this.log("info", "realtime.recovered");
        this.degraded = false;
        void this.reconcile(); // the subscription may have missed messages while it was down
      },
      onDegraded: () => {
        if (!this.degraded) {
          this.degraded = true;
          m.realtime.add(1, { outcome: "broker_degraded" });
          this.log("warn", "realtime.degraded", { reason: "broker-unavailable" });
        }
      },
    });
  }

  get streams(): number {
    return this.total;
  }
  get isDegraded(): boolean {
    return this.degraded;
  }
  private log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
    this.opts.log?.(level, event, fields);
  }

  // ---- publishing (after a database COMMIT) ----
  // Local clients are served immediately (also when Redis is down); other processes hear it via the broker.
  // The local copy that comes back through the broker is dropped by the version check. Never throws.
  publish(state: InventoryState): void {
    if (this.closed) return;
    this.deliver(state);
    if (!this.broker) return;
    this.stats.published++;
    this.broker.publish(state).catch(() => {
      this.stats.publishFailed++;
      m.realtime.add(1, { outcome: "publish_failed" });
      this.log("warn", "realtime.publish_failed", { eventId: state.eventId }); // ids only; the booking stays valid
    });
  }

  // ---- subscribing ----
  // Gap-safe ordering: the client is registered FIRST (so notifications that arrive during the read are kept,
  // newest only), THEN the snapshot is read, THEN pending is flushed if newer. No window where a commit is invisible.
  async subscribe(eventId: number, address: string, res: ServerResponse): Promise<SubscribeResult> {
    if (this.closing) return "closing";
    if (this.total >= this.opts.maxStreams || (this.perAddress.get(address) ?? 0) >= this.opts.maxStreamsPerAddress) {
      this.stats.rejected++;
      m.realtime.add(1, { outcome: "rejected" });
      return "capacity";
    }
    const client: Client = { res, eventId, address, ready: false, lastVersion: -1, pending: undefined, blockedSince: undefined, gone: false };
    this.register(client);
    res.once("close", () => this.drop(client));
    res.on("error", () => this.drop(client));
    let rows: InventoryState[];
    try {
      rows = await this.source.read([eventId]);
    } catch (err) {
      this.drop(client, false);
      throw err; // the error boundary turns a database outage into 503
    }
    if (client.gone) return "ok"; // the peer left while we were reading
    const snap = rows[0];
    if (!snap) {
      this.drop(client, false);
      return "not-found";
    }
    res.socket?.setNoDelay(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no", // nginx: do not buffer this response
      Connection: "keep-alive",
    });
    res.write("retry: 3000\n\n"); // EventSource reconnect delay hint (ms)
    client.ready = true;
    this.send(client, "tickets.snapshot", snap);
    const p = client.pending;
    client.pending = undefined;
    if (p && p.version > client.lastVersion) this.offer(client, p);
    return "ok";
  }

  private register(c: Client): void {
    let set = this.byEvent.get(c.eventId);
    if (!set) this.byEvent.set(c.eventId, (set = new Set()));
    set.add(c);
    this.perAddress.set(c.address, (this.perAddress.get(c.address) ?? 0) + 1);
    this.total++;
    m.streams.add(1);
  }

  // `destroy` is false only while no headers were written: the controller still owns the response then (404, 503).
  private drop(c: Client, destroy = true): void {
    if (c.gone) return;
    c.gone = true;
    c.pending = undefined;
    const set = this.byEvent.get(c.eventId);
    if (set?.delete(c) && set.size === 0) this.byEvent.delete(c.eventId);
    const n = (this.perAddress.get(c.address) ?? 1) - 1;
    if (n <= 0) this.perAddress.delete(c.address);
    else this.perAddress.set(c.address, n);
    this.total--;
    m.streams.add(-1);
    if (destroy && !c.res.writableEnded && !c.res.destroyed) c.res.destroy();
  }

  // ---- delivery ----
  private deliver(s: InventoryState): void {
    const set = this.byEvent.get(s.eventId);
    if (!set) return;
    for (const c of [...set]) this.offer(c, s);
  }

  // The one place that decides whether a state is shown: only newer than what the client has, never a rollback.
  private offer(c: Client, s: InventoryState): void {
    if (c.gone || s.version <= c.lastVersion) return;
    if (!c.ready || c.blockedSince !== undefined) {
      // Cannot write now: remember ONLY the newest state (latest-state semantics, so memory per client is O(1)).
      if (!c.pending || s.version > c.pending.version) c.pending = s;
      return;
    }
    this.send(c, "tickets.updated", s);
  }

  private send(c: Client, event: string, s: InventoryState): void {
    c.lastVersion = s.version;
    this.stats.delivered++;
    m.realtime.add(1, { outcome: "delivered" });
    if (!c.res.write(frame(event, s))) {
      // The kernel/socket buffer is full: stop writing until 'drain' (backpressure), keep only the newest state.
      c.blockedSince = this.now();
      c.res.once("drain", () => {
        c.blockedSince = undefined;
        const p = c.pending;
        c.pending = undefined;
        if (p) this.offer(c, p);
      });
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  // ---- reconciliation: the authoritative re-read that makes the system self-healing ----
  // Runs on a timer, and right after the broker subscription (re)connects. One query for ALL watched events.
  async reconcile(): Promise<void> {
    if (this.refreshing || this.closed || this.byEvent.size === 0) return;
    this.refreshing = true;
    this.stats.reconcileRuns++;
    try {
      const ids = [...this.byEvent.keys()];
      const rows = await this.source.read(ids);
      const seen = new Set<number>();
      for (const s of rows) {
        seen.add(s.eventId);
        this.deliver(s);
      }
      for (const id of ids) {
        if (seen.has(id)) continue; // deleted event: end its streams (the client re-subscribes and gets 404)
        for (const c of [...(this.byEvent.get(id) ?? [])]) {
          if (c.ready && !c.res.writableEnded) c.res.write(`event: tickets.removed\ndata: ${JSON.stringify({ type: "tickets.removed", eventId: id })}\n\n`);
          c.res.end();
          this.drop(c);
        }
      }
    } catch {
      this.stats.reconcileFailed++;
      m.realtime.add(1, { outcome: "reconcile_failed" });
      this.log("warn", "realtime.reconcile_failed"); // clients keep their last state; the next tick retries
    } finally {
      this.refreshing = false;
    }
  }

  // ---- liveness: heartbeat comments + disconnect clients that stopped reading ----
  private heartbeat(): void {
    const now = this.now();
    for (const set of this.byEvent.values()) {
      for (const c of [...set]) {
        if (c.blockedSince !== undefined) {
          if (now - c.blockedSince >= this.opts.stallTimeoutMs) {
            this.stats.slowClosed++;
            m.realtime.add(1, { outcome: "slow_client_closed" });
            this.log("warn", "realtime.slow_client_closed", { eventId: c.eventId });
            this.drop(c);
          }
          continue; // never queue a heartbeat behind a full buffer
        }
        if (c.ready) c.res.write(": ping\n\n");
      }
    }
  }

  // ---- shutdown (lecture 19) ----
  /** Stop admitting streams and end every open one, so server.close() can finish. Idempotent. */
  closeStreams(): void {
    this.closing = true;
    for (const set of [...this.byEvent.values()]) {
      for (const c of [...set]) {
        if (!c.res.writableEnded) c.res.end();
        this.drop(c);
      }
    }
  }

  async close(): Promise<void> {
    this.closeStreams();
    this.closed = true;
    clearInterval(this.refreshTimer);
    clearInterval(this.heartbeatTimer);
    await this.broker?.close();
  }
}
