import type { IncomingMessage, ServerResponse } from "node:http";
import type pg from "pg";
import { NO_STORE, sendJson } from "../../http/app.ts";
import { isIdentityEncoding, isJsonContentType, readBody } from "../../json.ts";
import { log } from "../../observability/logger.ts";
import { verify } from "./signature.ts";

// Lecture 30: inbound callbacks from the MOCK payment provider ("mockpay").
//
// Contract (documented in docs/api/openapi.yaml and ADR-028):
//   503  receiver not configured (no secret)        -> provider retries later
//   415  not application/json / compressed          (checked before reading)
//   413  body larger than MAX_WEBHOOK_BYTES          (bounded read)
//   401  missing/malformed/stale/mismatched signature: NOTHING is parsed or stored
//   400  authenticated but not UTF-8 JSON
//   422  authenticated JSON whose envelope or known-type data is invalid
//   200  stored durably (or already stored: duplicate) -- sent only AFTER the INSERT committed.
// Unknown types and unknown/mismatched payment references are ACCEPTED (200) and later marked
// ignored/quarantined by the worker: the provider cannot fix them by retrying, and nothing is applied.

export const MOCKPAY = "mockpay";
export const MAX_WEBHOOK_BYTES = 8 * 1024;
export const PAYMENT_TYPES = ["payment.succeeded", "payment.refunded"] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

export interface PaymentEventData {
  payment_id: string;
  booking_id: number;
  amount: number; // minor units
  currency: string;
}
export interface WebhookEnvelope {
  id: string;
  type: string;
  data: unknown;
}

// Test-only seams (never wired from configuration or a request), like BookingFaults.
export interface ReceiverFaults {
  beforeInsert?: () => Promise<void>;
  afterInsert?: () => Promise<void>;
}

export interface ReceiverOptions {
  pool: pg.Pool;
  /** Current secret first; a previous one may follow during a rotation window. Empty = not configured. */
  secrets: readonly string[];
  toleranceSec: number;
  now?: () => number; // ms
  faults?: ReceiverFaults;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function validatePaymentData(data: unknown): PaymentEventData | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const ok =
    typeof d["payment_id"] === "string" && /^pay_[A-Za-z0-9]{1,48}$/.test(d["payment_id"]) &&
    Number.isSafeInteger(d["booking_id"]) && (d["booking_id"] as number) > 0 &&
    Number.isSafeInteger(d["amount"]) && (d["amount"] as number) > 0 &&
    typeof d["currency"] === "string" && /^[A-Z]{3}$/.test(d["currency"]);
  return ok ? { payment_id: d["payment_id"] as string, booking_id: d["booking_id"] as number, amount: d["amount"] as number, currency: d["currency"] as string } : null;
}

export function validateEnvelope(value: unknown): WebhookEnvelope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v["id"] !== "string" || !/^evt_[A-Za-z0-9_-]{1,60}$/.test(v["id"])) return null;
  if (typeof v["type"] !== "string" || !/^[a-z]+(\.[a-z_]+){1,3}$/.test(v["type"]) || v["type"].length > 64) return null;
  if ((PAYMENT_TYPES as readonly string[]).includes(v["type"]) && !validatePaymentData(v["data"])) return null;
  return { id: v["id"], type: v["type"], data: v["data"] ?? null };
}

export function createMockPayReceiver(opts: ReceiverOptions) {
  const now = opts.now ?? Date.now;
  const reject = (res: ServerResponse, status: number, error: string, code: string, close = false) =>
    sendJson(res, status, { error, code }, close ? { ...NO_STORE, Connection: "close" } : NO_STORE);

  return async function receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (opts.secrets.length === 0) return reject(res, 503, "Service Unavailable", "WEBHOOKS_NOT_CONFIGURED", true);
    if (!isJsonContentType(req.headers["content-type"]) || !isIdentityEncoding(req.headers["content-encoding"])) {
      return reject(res, 415, "Unsupported Media Type", "UNSUPPORTED_MEDIA", true);
    }
    if (Number(req.headers["content-length"]) > MAX_WEBHOOK_BYTES) return reject(res, 413, "Payload Too Large", "TOO_LARGE", true);
    const raw = await readBody(req, MAX_WEBHOOK_BYTES);
    if (raw === null) return reject(res, 413, "Payload Too Large", "TOO_LARGE", true);

    // Authenticate the EXACT bytes received, before any parsing: unauthenticated input never reaches JSON.parse.
    const header = req.headers["x-mockpay-signature"];
    const v = verify(typeof header === "string" ? header : undefined, raw, opts.secrets, Math.floor(now() / 1000), opts.toleranceSec);
    if (!v.ok) {
      log("warn", "webhook.rejected", { provider: MOCKPAY, reason: v.reason }); // never the header or body
      return reject(res, 401, "Unauthorized", v.reason === "stale" ? "STALE_SIGNATURE" : "INVALID_SIGNATURE");
    }

    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(raw));
    } catch {
      return reject(res, 400, "Bad Request", "MALFORMED_JSON");
    }
    const env = validateEnvelope(value);
    if (!env) return reject(res, 422, "Unprocessable Content", "INVALID_EVENT");

    await opts.faults?.beforeInsert?.();
    // Single autocommit statement: when it returns, the row is durable. Only then do we answer 2xx.
    const ins = await opts.pool.query(
      `INSERT INTO webhook_inbox (provider, event_id, event_type, payload) VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider, event_id) DO NOTHING`,
      [MOCKPAY, env.id, env.type, JSON.stringify({ id: env.id, type: env.type, data: env.data })],
    );
    const duplicate = ins.rowCount === 0;
    await opts.faults?.afterInsert?.();
    log("info", "webhook.accepted", { provider: MOCKPAY, eventId: env.id, type: env.type, duplicate });
    sendJson(res, 200, { received: true, duplicate }, NO_STORE);
  };
}
