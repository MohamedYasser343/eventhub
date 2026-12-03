import type pg from "pg";
import { withTransaction } from "../../db/pool.ts";
import { log } from "../../observability/logger.ts";
import { validatePaymentData } from "./receiver.ts";
import type { PaymentEventData } from "./receiver.ts";

// Lecture 30: applies stored inbound events. PostgreSQL is the ONLY idempotency authority (no Redis):
// the inbox row is locked (FOR UPDATE SKIP LOCKED), the payment row is locked, the conditional state
// transition and the inbox status change commit TOGETHER. A crash or throw anywhere before COMMIT rolls
// back both, so the row is simply still `pending` for the next worker (restart recovery needs no lease:
// the work holds no network call, and a dead connection releases its row lock).
//
// Payment state machine (one row per booking, UNIQUE booking_id):
//   pending --succeeded--> paid --refunded--> refunded (terminal)
// - a repeated or second distinct "succeeded" for a paid/refunded payment: recorded no-op (never re-applied)
// - a stale "succeeded" after "refunded": no-op, never regresses the terminal state
// - "refunded" while still pending (arrived before "succeeded"): ambiguous. If an authoritative lookup is
//   available, ask the provider (outside any transaction) and apply what it says; otherwise defer with
//   backoff, and after the attempt budget quarantine as `needs-reconciliation` (never guess).

export type ProviderPaymentStatus = "pending" | "paid" | "refunded";
export interface InboxOptions {
  maxAttempts?: number; // processing attempts before `failed`/`needs-reconciliation`
  baseDelayMs?: number;
  now?: () => number;
  /** Authoritative provider state (the mock provider in tests/experiments). Optional. */
  lookup?: (paymentId: string) => Promise<ProviderPaymentStatus | undefined>;
  /** Test-only seam: throw inside the transaction, after the business update, before COMMIT. */
  faults?: { beforeCommit?: () => Promise<void> };
}

type Outcome =
  | { status: "processed"; outcome: "applied" | "applied-reconciled" | "no-op" | "ignored" }
  | { status: "quarantined"; outcome: "unknown-payment" | "mismatch" | "invalid-data" | "needs-reconciliation" }
  | { status: "deferred"; outcome: "out-of-order"; paymentId: string };

class Deferred extends Error {
  constructor(readonly paymentId: string) {
    super("out-of-order");
    this.name = "Deferred";
  }
}

interface InboxRow {
  provider: string;
  event_id: string;
  event_type: string;
  payload: { data?: unknown };
  attempts: number;
}

export class InboxProcessor {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly now: () => number;

  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: InboxOptions = {},
  ) {
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 1_000;
    this.now = opts.now ?? Date.now;
  }

  /** Processes due rows until none are left (or `limit`). Returns how many rows were handled. */
  async drain(limit = 100): Promise<number> {
    let n = 0;
    while (n < limit && (await this.processOne())) n++;
    return n;
  }

  /** Claims and handles ONE due row. false = nothing due. */
  async processOne(): Promise<boolean> {
    let claimed: InboxRow | undefined;
    const run = (target?: InboxRow, truth?: ProviderPaymentStatus) =>
      withTransaction(async (c) => {
        const r = target
          ? await c.query<InboxRow>(
              `SELECT provider, event_id, event_type, payload, attempts FROM webhook_inbox
                WHERE provider = $1 AND event_id = $2 AND status = 'pending' FOR UPDATE SKIP LOCKED`,
              [target.provider, target.event_id],
            )
          : await c.query<InboxRow>(
              `SELECT provider, event_id, event_type, payload, attempts FROM webhook_inbox
                WHERE status = 'pending' AND next_attempt_at <= $1
                ORDER BY received_at, event_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
              // +1 ms: the receiver stores next_attempt_at = DEFAULT now() (microseconds) while this clock has
              // millisecond resolution, so a row received earlier in the SAME millisecond would look "not yet due"
              // (lecture 31: first CI run exposed it). Due = scheduled before the end of the current millisecond.
              [new Date(this.now() + 1)],
            );
        const row = r.rows[0];
        if (!row) return null;
        claimed = row;
        const out = await this.apply(c, row, truth);
        if (out.status === "deferred") throw new Deferred(out.paymentId); // roll back; decided outside
        await c.query(
          `UPDATE webhook_inbox SET status = $3, outcome = $4, attempts = attempts + 1, processed_at = $5, last_error = NULL
            WHERE provider = $1 AND event_id = $2`,
          [row.provider, row.event_id, out.status, out.outcome, new Date(this.now())],
        );
        await this.opts.faults?.beforeCommit?.();
        return out;
      }, this.pool);

    let error: unknown;
    try {
      const out = await run();
      if (out === null) return false;
      this.logDone(claimed!, out);
      return true;
    } catch (err) {
      if (!claimed) throw err; // could not even claim (e.g. database down): let the caller back off
      error = err;
    }
    // Ambiguous order: ask the authority with NO transaction open (a provider call must never hold row
    // locks), then re-run the transaction, which re-checks every state under lock.
    if (error instanceof Deferred && this.opts.lookup) {
      const truth = await this.opts.lookup(error.paymentId).catch(() => undefined);
      if (truth === "refunded") {
        try {
          const out = await run(claimed, truth);
          if (out === null) return true; // another worker took it meanwhile
          this.logDone(claimed!, out);
          return true;
        } catch (err) {
          error = err;
        }
      }
    }
    await this.reschedule(claimed!, error);
    return true;
  }

  private logDone(row: InboxRow, out: Exclude<Outcome, { status: "deferred" }>): void {
    log("info", "webhook.processed", { provider: row.provider, eventId: row.event_id, type: row.event_type, status: out.status, outcome: out.outcome });
  }

  // Outside the rolled-back transaction: count the attempt and back off (or give up).
  private async reschedule(row: InboxRow, err: unknown): Promise<void> {
    const attempts = row.attempts + 1;
    const deferred = err instanceof Deferred;
    const exhausted = attempts >= this.maxAttempts;
    const status = exhausted ? (deferred ? "quarantined" : "failed") : "pending";
    const outcome = exhausted && deferred ? "needs-reconciliation" : null;
    const delay = this.baseDelayMs * 2 ** Math.min(attempts - 1, 10);
    const name = deferred ? "out-of-order" : err instanceof Error ? err.name : "unknown";
    await this.pool.query(
      `UPDATE webhook_inbox SET status = $3, outcome = $4, attempts = $5, next_attempt_at = $6, last_error = $7
        WHERE provider = $1 AND event_id = $2 AND status = 'pending'`,
      [row.provider, row.event_id, status, outcome, attempts, new Date(this.now() + delay), name],
    );
    log(deferred ? "info" : "warn", "webhook.retry_scheduled", { provider: row.provider, eventId: row.event_id, attempts, status, error: name });
  }

  private async apply(c: pg.PoolClient, row: InboxRow, truth?: ProviderPaymentStatus): Promise<Outcome> {
    if (row.event_type !== "payment.succeeded" && row.event_type !== "payment.refunded") return { status: "processed", outcome: "ignored" };
    const data = validatePaymentData(row.payload.data);
    if (!data) return { status: "quarantined", outcome: "invalid-data" };
    // Lock the payment row: concurrent events for the SAME payment (any id, any process) serialize here.
    const p = await c.query<{ booking_id: number; amount_minor: number; currency: string; status: ProviderPaymentStatus }>(
      "SELECT booking_id, amount_minor, currency, status FROM payment_intents WHERE id = $1 FOR UPDATE",
      [data.payment_id],
    );
    const pay = p.rows[0];
    if (!pay) return { status: "quarantined", outcome: "unknown-payment" };
    // Authoritative data wins: the payload never decides price, currency or which booking is paid.
    if (pay.booking_id !== data.booking_id || pay.amount_minor !== data.amount || pay.currency !== data.currency) {
      return { status: "quarantined", outcome: "mismatch" };
    }
    return row.event_type === "payment.succeeded" ? this.succeeded(c, data, pay.status) : this.refunded(c, data, pay.status, truth);
  }

  private async succeeded(c: pg.PoolClient, data: PaymentEventData, current: ProviderPaymentStatus): Promise<Outcome> {
    if (current !== "pending") return { status: "processed", outcome: "no-op" }; // duplicate logical event, or stale after refund
    await c.query("UPDATE payment_intents SET status = 'paid', paid_at = $2 WHERE id = $1 AND status = 'pending'", [data.payment_id, new Date(this.now())]);
    return { status: "processed", outcome: "applied" };
  }

  private async refunded(c: pg.PoolClient, data: PaymentEventData, current: ProviderPaymentStatus, truth?: ProviderPaymentStatus): Promise<Outcome> {
    if (current === "refunded") return { status: "processed", outcome: "no-op" };
    if (current === "paid") {
      await c.query("UPDATE payment_intents SET status = 'refunded', refunded_at = $2 WHERE id = $1 AND status = 'paid'", [data.payment_id, new Date(this.now())]);
      return { status: "processed", outcome: "applied" };
    }
    // pending: the refund overtook the success event. Only the provider's authoritative answer (fetched
    // outside this transaction, see processOne) may resolve it; otherwise defer instead of guessing.
    if (truth === "refunded") {
      const at = new Date(this.now());
      await c.query("UPDATE payment_intents SET status = 'refunded', paid_at = $2, refunded_at = $2 WHERE id = $1 AND status = 'pending'", [data.payment_id, at]);
      return { status: "processed", outcome: "applied-reconciled" };
    }
    return { status: "deferred", outcome: "out-of-order", paymentId: data.payment_id };
  }
}
