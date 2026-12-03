import { randomBytes } from "node:crypto";
import type pg from "pg";
import { checkUrl } from "./destination.ts";
import type { DestinationPolicy } from "./destination.ts";
import { WEBHOOK_EVENT_TYPES } from "./outbox.ts";

// Lecture 30: TRUSTED operations with no public route yet (a self-service subscription API and a real
// checkout are deferred). Used by tests, the lab experiment and, later, an approved admin surface.

export type CreateSubscription =
  | { ok: true; id: number; secret: string }
  | { ok: false; reason: string };

/** The URL must pass the destination policy at creation time (it is checked again at every send). */
export async function createSubscription(
  pool: pg.Pool,
  input: { ownerId: number; url: string; eventTypes: readonly string[]; policy: DestinationPolicy; secret?: string },
): Promise<CreateSubscription> {
  const url = checkUrl(input.url, input.policy);
  if (!url.ok) return { ok: false, reason: url.reason };
  if (input.eventTypes.length === 0 || !input.eventTypes.every((t) => (WEBHOOK_EVENT_TYPES as readonly string[]).includes(t))) return { ok: false, reason: "event-types" };
  const secret = input.secret ?? `whsec_${randomBytes(24).toString("hex")}`;
  const r = await pool.query<{ id: number }>(
    "INSERT INTO webhook_subscriptions (owner_id, url, event_types, secret) VALUES ($1, $2, $3, $4) RETURNING id",
    [input.ownerId, url.url.href, [...new Set(input.eventTypes)], secret],
  );
  return { ok: true, id: r.rows[0]!.id, secret };
}

/** Synthetic payment for an existing booking; the amount is EventHub's authoritative expectation. */
export async function createPaymentIntent(pool: pg.Pool, p: { id: string; bookingId: number; amountMinor: number; currency: string }): Promise<void> {
  await pool.query("INSERT INTO payment_intents (id, booking_id, amount_minor, currency) VALUES ($1, $2, $3, $4)", [p.id, p.bookingId, p.amountMinor, p.currency]);
}
