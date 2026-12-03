import { signatureHeader } from "./signature.ts";
import type { ProviderPaymentStatus } from "./inbox.ts";

// Lecture 30: a LOCAL mock payment provider ("mockpay"). Synthetic schema, documented in ADR-028; it is not
// Stripe's or any real provider's format. It keeps its own authoritative payment state (for reconciliation)
// and sends signed callbacks. Never pointed at a real provider or real money.

export interface MockPayment {
  payment_id: string;
  booking_id: number;
  amount: number;
  currency: string;
}

export class MockPayProvider {
  readonly state = new Map<string, ProviderPaymentStatus>();
  private seq = 0;

  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {}

  event(type: "payment.succeeded" | "payment.refunded", p: MockPayment, id = `evt_mock_${process.pid}_${++this.seq}`): { id: string; type: string; data: MockPayment } {
    this.state.set(p.payment_id, type === "payment.succeeded" ? "paid" : "refunded");
    return { id, type, data: p };
  }

  /** Signs the EXACT bytes that are sent. `timestampSec` lets experiments send stale or future signatures. */
  sign(raw: Buffer, timestampSec = Math.floor(this.now() / 1000), secret = this.secret): string {
    return signatureHeader(secret, timestampSec, raw);
  }

  async send(url: string, body: string | Buffer, opts: { timestampSec?: number; signature?: string | null } = {}): Promise<Response> {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const sig = opts.signature === undefined ? this.sign(raw, opts.timestampSec) : opts.signature;
    if (sig !== null) headers["X-MockPay-Signature"] = sig;
    return fetch(url, { method: "POST", headers, body: new Uint8Array(raw) });
  }

  /** Authoritative read (what a reconciliation job would fetch from the provider's API). */
  lookup = async (paymentId: string): Promise<ProviderPaymentStatus | undefined> => this.state.get(paymentId);
}
