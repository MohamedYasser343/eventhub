import { createClient } from "redis";
import type { Broker, InventoryState } from "./hub.ts";

export const INVENTORY_CHANNEL = "eventhub:inventory:v1";

// Redis Pub/Sub transport (lecture 26). TWO dedicated connections, separate from the cache client: a
// connection in subscriber mode cannot run other commands, and a blocked/slow cache must not delay delivery.
// Delivery is at-most-once; the hub's periodic reconciliation is what makes the system converge.
export class RedisBroker implements Broker {
  private readonly sub;
  private readonly pub;

  constructor(url: string, private readonly channel = INVENTORY_CHANNEL) {
    const opts = {
      url,
      disableOfflineQueue: true, // while disconnected a publish fails at once instead of queueing without bound
      socket: { connectTimeout: 500, reconnectStrategy: (retries: number) => Math.min(50 * 2 ** retries, 2_000) },
    };
    this.sub = createClient(opts);
    this.pub = createClient(opts);
    // Never log the URL (it may hold a password). An unhandled 'error' event would crash the process.
    this.sub.on("error", () => {});
    this.pub.on("error", () => {});
    this.sub.unref();
    this.pub.unref();
  }

  start(h: { onMessage: (s: InventoryState) => void; onReady: () => void; onDegraded: () => void }): void {
    this.sub.on("ready", h.onReady);
    this.sub.on("end", h.onDegraded);
    this.sub.on("reconnecting", h.onDegraded);
    this.sub.on("error", h.onDegraded);
    // node-redis re-issues SUBSCRIBE by itself after a reconnect; 'ready' above then triggers the reconcile.
    void this.sub.connect().then(() => this.sub.subscribe(this.channel, (raw) => {
      const s = parse(raw);
      if (s) h.onMessage(s); // malformed input from the channel is ignored, never trusted
    })).catch(() => h.onDegraded());
    void this.pub.connect().catch(() => {});
  }

  async publish(state: InventoryState): Promise<void> {
    await this.pub.publish(this.channel, JSON.stringify(state));
  }

  async close(): Promise<void> {
    await Promise.all([this.sub, this.pub].map(async (c) => {
      if (!c.isOpen) return;
      // The timer is deliberately NOT unref'd: while QUIT is in flight it keeps the event loop (and so the
      // shutdown sequence) alive, because the clients themselves are unref'd. It is cleared right after.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([c.quit(), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error("quit timeout")), 500)))]);
      } catch {
        c.destroy();
      } finally {
        clearTimeout(timer);
      }
    }));
  }
}

function parse(raw: string): InventoryState | undefined {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (Object.keys(v).length !== 3) return undefined;
    const { eventId, seats, version } = v;
    if (!Number.isSafeInteger(eventId) || !Number.isSafeInteger(seats) || !Number.isSafeInteger(version)) return undefined;
    return { eventId: eventId as number, seats: seats as number, version: version as number };
  } catch {
    return undefined;
  }
}
