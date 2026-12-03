import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withTransaction } from "../../db/pool.ts";
import { log } from "../../observability/logger.ts";
import { checkUrl } from "./destination.ts";
import type { DestinationPolicy } from "./destination.ts";
import { signatureHeader } from "./signature.ts";
import type { SendResult, Transport } from "./transport.ts";

// Lecture 30: EventHub as a webhook PROVIDER, via a transactional outbox.
//
//   booking tx: UPDATE seats + INSERT booking + INSERT outbox_events  (all or nothing: no dual write)
//   materialize(): committed outbox row -> one webhook_deliveries row per matching subscription (UNIQUE)
//   deliverDue():  claim with a lease (short tx) -> signed HTTP POST with NO transaction open -> record
//
// Guarantee: AT-LEAST-ONCE per (event, subscription). A crash after the POST but before recording it
// re-sends after the lease expires; subscribers dedupe on the stable X-EventHub-Event-Id.

export const WEBHOOK_EVENT_TYPES = ["booking.created"] as const;

/** Called INSIDE the booking transaction. */
export async function insertOutboxEvent(c: pg.PoolClient, e: { type: string; bookingId: number; ownerId: number; payload: Record<string, unknown> }): Promise<void> {
  await c.query("INSERT INTO outbox_events (event_type, booking_id, owner_id, payload) VALUES ($1, $2, $3, $4)", [e.type, e.bookingId, e.ownerId, JSON.stringify(e.payload)]);
}

export interface DispatcherOptions {
  transport: Transport;
  policy: DestinationPolicy;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  leaseMs?: number;
  batch?: number;
  now?: () => number;
  random?: () => number; // [0, 1): injectable for deterministic jitter in tests
}

interface Claimed {
  id: number;
  outbox_id: number;
  attempts: number;
  lease_token: string;
  url: string;
  secret: string;
  enabled: boolean;
  subscription_id: number;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

export type DeliveryOutcome = "delivered" | "retry" | "failed" | "cancelled" | "lease-lost";

export class WebhookDispatcher {
  private readonly o: Required<Omit<DispatcherOptions, "transport" | "policy">> & Pick<DispatcherOptions, "transport" | "policy">;

  constructor(private readonly pool: pg.Pool, opts: DispatcherOptions) {
    this.o = { maxAttempts: 6, baseDelayMs: 1_000, maxDelayMs: 5 * 60_000, leaseMs: 30_000, batch: 20, now: Date.now, random: Math.random, ...opts };
  }

  /** Exponential backoff with FULL jitter, capped; a Retry-After hint is honored up to the cap. */
  backoffMs(attempt: number, retryAfterSec?: number): number {
    const ceiling = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** Math.min(attempt - 1, 20));
    const jittered = Math.floor(this.o.random() * ceiling);
    return retryAfterSec === undefined ? jittered : Math.min(this.o.maxDelayMs, Math.max(jittered, retryAfterSec * 1000));
  }

  /** Committed outbox events -> deliveries. Returns the number of outbox events materialized. */
  async materialize(): Promise<number> {
    return withTransaction(async (c) => {
      const ev = await c.query<{ id: number; event_type: string; owner_id: number }>(
        "SELECT id, event_type, owner_id FROM outbox_events WHERE materialized_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED",
        [this.o.batch],
      );
      const now = new Date(this.o.now());
      for (const e of ev.rows) {
        await c.query(
          `INSERT INTO webhook_deliveries (outbox_id, subscription_id, next_attempt_at)
           SELECT $1, s.id, $4 FROM webhook_subscriptions s
            WHERE s.owner_id = $2 AND s.enabled AND $3 = ANY (s.event_types)
           ON CONFLICT (outbox_id, subscription_id) DO NOTHING`,
          [e.id, e.owner_id, e.event_type, now],
        );
        await c.query("UPDATE outbox_events SET materialized_at = $2 WHERE id = $1", [e.id, now]);
      }
      return ev.rowCount ?? 0;
    }, this.pool);
  }

  /** Claims due deliveries (or ones whose lease expired: a crashed sender) and sends them concurrently. */
  async deliverDue(): Promise<Record<DeliveryOutcome, number>> {
    const token = randomUUID();
    const now = this.o.now();
    // Short transaction: the claim commits BEFORE any network call, so no row lock is held while waiting on a subscriber.
    const claimed = await this.pool.query<Claimed>(
      `WITH due AS (
         SELECT id FROM webhook_deliveries
          WHERE (status = 'pending' AND next_attempt_at <= $1) OR (status = 'processing' AND lease_until < $1)
          ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED
       ), upd AS (
         UPDATE webhook_deliveries d SET status = 'processing', lease_until = $3, lease_token = $4, attempts = d.attempts + 1
           FROM due WHERE d.id = due.id
         RETURNING d.id, d.outbox_id, d.subscription_id, d.attempts, d.lease_token
       )
       SELECT upd.*, s.url, s.secret, s.enabled, o.event_type, o.payload, o.created_at
         FROM upd JOIN webhook_subscriptions s ON s.id = upd.subscription_id JOIN outbox_events o ON o.id = upd.outbox_id`,
      [new Date(now), this.o.batch, new Date(now + this.o.leaseMs), token],
    );
    const counts: Record<DeliveryOutcome, number> = { delivered: 0, retry: 0, failed: 0, cancelled: 0, "lease-lost": 0 };
    // Independent deliveries: one slow subscriber costs at most the transport timeout, not other subscribers' turns.
    const results = await Promise.all(claimed.rows.map((d) => this.deliverOne(d)));
    for (const r of results) counts[r]++;
    return counts;
  }

  private async deliverOne(d: Claimed): Promise<DeliveryOutcome> {
    if (!d.enabled) return this.finish(d, "cancelled", undefined, "subscription-disabled", 0);
    const body = Buffer.from(JSON.stringify({ id: `evt_${d.outbox_id}`, type: d.event_type, created_at: d.created_at.toISOString(), data: d.payload }));
    const ts = Math.floor(this.o.now() / 1000);
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "EventHub-Webhooks/1",
      "X-EventHub-Event-Id": `evt_${d.outbox_id}`, // stable across attempts: the subscriber's dedup key
      "X-EventHub-Delivery-Id": String(d.id),
      "X-EventHub-Attempt": String(d.attempts),
      "X-EventHub-Signature": signatureHeader(d.secret, ts, body), // fresh per attempt
    };
    const started = Date.now();
    // Re-check the stored URL against the CURRENT policy: a subscription saved under another policy is not trusted.
    const result: SendResult = checkUrl(d.url, this.o.policy).ok ? await this.o.transport(d.url, body, headers) : { kind: "error", error: "blocked" };
    const ms = Date.now() - started;

    if (result.kind === "response") {
      const s = result.status;
      if (s >= 200 && s < 300) return this.finish(d, "delivered", s, null, ms);
      const retryable = s === 408 || s === 429 || s >= 500;
      if (!retryable) return this.finish(d, "failed", s, s >= 300 && s < 400 ? "redirect-not-followed" : "rejected", ms);
      return this.retryOrFail(d, s, `http-${s}`, ms, result.retryAfterSec);
    }
    if (result.error === "blocked") return this.finish(d, "failed", undefined, "destination-blocked", ms); // permanent: never retried
    return this.retryOrFail(d, undefined, result.error, ms, undefined);
  }

  private retryOrFail(d: Claimed, status: number | undefined, error: string, ms: number, retryAfterSec: number | undefined): Promise<DeliveryOutcome> {
    if (d.attempts >= this.o.maxAttempts) return this.finish(d, "failed", status, `${error};attempts-exhausted`, ms);
    return this.finish(d, "retry", status, error, ms, this.o.now() + this.backoffMs(d.attempts, retryAfterSec));
  }

  // Records the attempt and the new state, but only while still holding the lease: if the lease expired and
  // another worker re-claimed the row, this worker's late result must not overwrite the newer state.
  private async finish(d: Claimed, outcome: Exclude<DeliveryOutcome, "lease-lost">, status: number | undefined, error: string | null, ms: number, nextAt?: number): Promise<DeliveryOutcome> {
    const dbStatus = outcome === "retry" ? "pending" : outcome;
    const now = new Date(this.o.now());
    const kept = await withTransaction(async (c) => {
      const u = await c.query(
        `UPDATE webhook_deliveries SET status = $3, last_status = $4, last_error = $5, lease_until = NULL, lease_token = NULL,
                next_attempt_at = COALESCE($6, next_attempt_at), delivered_at = CASE WHEN $3 = 'delivered' THEN $7 ELSE delivered_at END
          WHERE id = $1 AND lease_token = $2`,
        [d.id, d.lease_token, dbStatus, status ?? null, error, nextAt === undefined ? null : new Date(nextAt), now],
      );
      if (u.rowCount !== 1) return false;
      await c.query("INSERT INTO webhook_attempts (delivery_id, attempt, http_status, error, duration_ms) VALUES ($1, $2, $3, $4, $5)", [d.id, d.attempts, status ?? null, error, ms]);
      return true;
    }, this.pool);
    // Redacted: host only (no path/query, which may carry tokens), never the secret or the body.
    let host = "invalid";
    try {
      host = new URL(d.url).host;
    } catch { /* keep "invalid" */ }
    log(outcome === "failed" ? "warn" : "info", "webhook.delivery", { deliveryId: d.id, subscriptionId: d.subscription_id, host, attempt: d.attempts, status: status ?? null, error, outcome: kept ? outcome : "lease-lost", durationMs: ms });
    return kept ? outcome : "lease-lost";
  }
}
