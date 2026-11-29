import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { idOf, ignoredBodyHeaders, forbidden, notFound, sendJson } from "../../http/app.ts";
import type { Authed, RouteContext } from "../../http/app.ts";
import { log } from "../../observability/logger.ts";
import type { Asset } from "./repository.ts";
import type { CoverError, CoverService } from "./service.ts";

const NO_STORE = { "Cache-Control": "no-store" };

// "Content-Length: 12345" only; anything else (absent, chunked, "1e3", "-1", "12 ", duplicates) is "unknown".
function declaredLength(req: IncomingMessage): number | undefined {
  if (req.headers["transfer-encoding"] !== undefined) return undefined; // chunked: the size is not known up front
  const raw = req.headers["content-length"];
  if (typeof raw !== "string" || !/^\d{1,12}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

export const toAssetJson = (a: Asset) => ({
  id: a.id,
  eventId: a.eventId,
  kind: a.kind,
  mode: a.mode,
  status: a.status,
  contentType: a.contentType,
  size: a.sizeBytes,
  sha256: a.sha256,
  filename: a.originalFilename,
  createdAt: a.createdAt.toISOString(),
});

// The only place cover failures become HTTP statuses. The request body may be unread (early rejection), so these
// answers close the connection instead of draining a possibly huge upload.
function sendCoverError(req: IncomingMessage, res: ServerResponse, error: CoverError): void {
  const close = { ...NO_STORE, Connection: "close" };
  switch (error.kind) {
    case "not-found": return notFound(res, ignoredBodyHeaders(req));
    case "forbidden": return forbidden(req, res);
    case "invalid": return sendJson(res, 422, { error: "Unprocessable Content" }, close);
    case "not-configured": return sendJson(res, 503, { error: "Service Unavailable", code: "STORAGE_NOT_CONFIGURED" }, { ...close, "Retry-After": "30" });
    case "length-required": return sendJson(res, 411, { error: "Length Required", detail: "send Content-Length (chunked uploads are not accepted)" }, close);
    case "too-large": return sendJson(res, 413, { error: "Payload Too Large", maxBytes: error.max }, close);
    case "unsupported-type": return sendJson(res, 415, { error: "Unsupported Media Type", allowed: ["image/png", "image/jpeg", "image/webp"] }, close);
    case "rejected": return sendJson(res, 422, { error: "Unprocessable Content", code: error.code }, close);
    case "conflict": return sendJson(res, 409, { error: "Conflict" }, close);
    case "aborted": return void res.destroy(); // the client is gone; there is nobody to answer
  }
}

const etagMatches = (header: string | undefined, etag: string): boolean =>
  header !== undefined && (header.trim() === "*" || header.split(",").map((t) => t.trim().replace(/^W\//, "")).includes(etag));

export function createCoversController(covers: CoverService) {
  return {
    // PUT /events/:id/cover — the body IS the image (Content-Type: image/png|jpeg|webp, Content-Length required).
    // Optional X-Filename is a display name only. 201 + asset metadata (never a URL or a key).
    async put(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const filename = req.headers["x-filename"];
      const r = await covers.upload(ctx.user, idOf(ctx), {
        body: req,
        contentLength: declaredLength(req),
        declaredType: req.headers["content-type"],
        filename: typeof filename === "string" ? filename : null,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      if (!r.ok) return sendCoverError(req, res, r.error);
      sendJson(res, 201, { data: toAssetJson(r.value) }, { ...NO_STORE, Location: `${ctx.prefix}/events/${r.value.eventId}/cover` });
    },

    // GET /events/:id/cover — public like the event itself (all events are public today). Only a READY, verified
    // asset is served; the type comes from the verified bytes; the validator is the SHA-256 of those bytes.
    async get(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
      const r = await covers.cover(idOf(ctx));
      if (!r.ok) return r.error.kind === "not-configured" ? sendCoverError(req, res, r.error) : notFound(res);
      const { asset, open } = r.value;
      const etag = `"${asset.sha256}"`;
      const headers = { ETag: etag, "Cache-Control": "no-cache", "Content-Type": asset.contentType!, "Content-Disposition": "inline" };
      if (etagMatches(req.headers["if-none-match"], etag)) {
        res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
        res.end();
        return;
      }
      const obj = await open(ctx.signal);
      if (!obj) {
        log("error", "assets.object_missing", { assetId: asset.id }); // a READY row without bytes: an integrity incident
        return notFound(res);
      }
      res.writeHead(200, { ...headers, "Content-Length": obj.size });
      if (req.method === "HEAD") {
        obj.body.destroy();
        res.end();
        return;
      }
      await pipeline(obj.body, res).catch(() => undefined); // a client that leaves mid-download just ends the pipe
    },
  };
}
