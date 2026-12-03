import { createHmac, timingSafeEqual } from "node:crypto";

// Lecture 30: one small signing scheme for BOTH directions (a documented mock protocol, not any real
// provider's format). Header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>." + raw body bytes>`.
// The timestamp is inside the MAC, so it cannot be swapped to refresh an old (replayed) message.

export function sign(secret: string, timestampSec: number, raw: Buffer): string {
  return createHmac("sha256", secret).update(`${timestampSec}.`).update(raw).digest("hex");
}

export function signatureHeader(secret: string, timestampSec: number, raw: Buffer): string {
  return `t=${timestampSec},v1=${sign(secret, timestampSec, raw)}`;
}

// Strict parse: exactly one t and 1-4 v1 values (a sender may sign with old and new secret during rotation).
export function parseSignatureHeader(header: string | undefined): { t: number; v1: string[] } | null {
  if (typeof header !== "string" || header.length > 600) return null;
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const m = /^(t|v1)=(.+)$/.exec(part.trim());
    if (!m) return null;
    if (m[1] === "t") {
      if (t !== undefined || !/^\d{1,12}$/.test(m[2]!)) return null;
      t = Number(m[2]);
    } else {
      if (!/^[a-f0-9]{64}$/.test(m[2]!)) return null;
      v1.push(m[2]!);
    }
  }
  return t === undefined || v1.length === 0 || v1.length > 4 ? null : { t, v1 };
}

export type VerifyResult = { ok: true; timestampSec: number } | { ok: false; reason: "malformed" | "stale" | "mismatch" };

// Order: header shape -> freshness -> MAC. Any configured secret may match (rotation window).
// timingSafeEqual hides how many leading bytes matched; it does not make the whole handler constant-time.
export function verify(header: string | undefined, raw: Buffer, secrets: readonly string[], nowSec: number, toleranceSec: number): VerifyResult {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSec - parsed.t) > toleranceSec) return { ok: false, reason: "stale" }; // too old OR too far in the future
  for (const secret of secrets) {
    const expected = Buffer.from(sign(secret, parsed.t, raw), "hex");
    for (const candidate of parsed.v1) {
      const got = Buffer.from(candidate, "hex");
      if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true, timestampSec: parsed.t };
    }
  }
  return { ok: false, reason: "mismatch" };
}
