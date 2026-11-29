import type { IncomingMessage, ServerResponse } from "node:http";
import { idOf, NO_STORE, notFound, sendJson } from "../http/app.ts";
import type { RouteContext } from "../http/app.ts";
import type { InventoryHub } from "./hub.ts";

// GET /events/:id/stream  (text/event-stream)
// Public, exactly like GET /events/:id (same visibility rules): the payload is only {eventId, availableTickets, version}.
// 404 no such event | 429 connection budget exhausted | 503 shutting down (or database unavailable, via the error boundary).
export function createStreamController(hub: InventoryHub, addressOf: (req: IncomingMessage) => string) {
  return {
    async stream(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
      const eventId = idOf(ctx);
      const r = await hub.subscribe(eventId, addressOf(req), res);
      if (r === "not-found") return notFound(res, NO_STORE);
      if (r === "capacity") return sendJson(res, 429, { error: "Too Many Requests", detail: "too many open streams" }, { ...NO_STORE, "Retry-After": "5" });
      if (r === "closing") return sendJson(res, 503, { error: "Service Unavailable" }, { ...NO_STORE, "Retry-After": "1", Connection: "close" });
      // "ok": the hub owns the response now. This promise ends, the response stays open until the peer leaves.
    },
  };
}
