import type { IncomingMessage, ServerResponse } from "node:http";
import { idOf, ignoredBodyHeaders, notFound, readJson, sendJson } from "../../http/app.ts";
import type { Authed } from "../../http/app.ts";
import { readJsonBody } from "../../json.ts";
import { toAssetJson } from "./controller.ts";
import type { Fail, UploadService } from "./uploads.ts";

const NO_STORE = { "Cache-Control": "no-store" }; // every response here may carry a signed URL: never cacheable

function sendFail(req: IncomingMessage, res: ServerResponse, f: Fail): void {
  switch (f.kind) {
    case "not-found": return notFound(res, { ...NO_STORE, ...ignoredBodyHeaders(req) });
    case "forbidden": return sendJson(res, 403, { error: "Forbidden" }, { ...NO_STORE, ...ignoredBodyHeaders(req) });
    case "not-configured": return sendJson(res, 503, { error: "Service Unavailable", code: "STORAGE_NOT_CONFIGURED" }, { ...NO_STORE, "Retry-After": "30" });
    case "quota": return sendJson(res, 429, { error: "Too Many Requests", code: "UPLOAD_QUOTA", detail: "finish or abort an unfinished upload first" }, { ...NO_STORE, "Retry-After": "60" });
    case "gone": return sendJson(res, 410, { error: "Gone", code: "UPLOAD_EXPIRED" }, NO_STORE);
    case "invalid": return sendJson(res, 422, { error: "Unprocessable Content", code: f.code, errors: f.errors ?? [] }, NO_STORE);
    case "unprocessable": return sendJson(res, 422, { error: "Unprocessable Content", code: f.code }, NO_STORE);
    case "conflict": return sendJson(res, 409, { error: "Conflict", code: f.code }, NO_STORE);
  }
}

// An empty body means "no JSON" (single-upload complete has nothing to say); anything else must be valid JSON.
async function optionalJson(req: IncomingMessage, res: ServerResponse): Promise<{ value: unknown } | null> {
  const hasBody = (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0") || req.headers["transfer-encoding"] !== undefined;
  if (!hasBody) return { value: {} };
  const r = await readJsonBody(req);
  if (r.ok) return { value: r.value };
  sendJson(res, r.status, { error: r.error }, r.status === 400 ? NO_STORE : { ...NO_STORE, Connection: "close" });
  return null;
}

export function createUploadsController(uploads: UploadService) {
  return {
    // POST /uploads/init -> 201 { id, mode, ..., upload: { method, url, headers } } | { partSize, partCount }
    async init(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const body = await readJson(req, res);
      if (!body) return;
      const r = await uploads.init(ctx.user, body.value);
      if (!r.ok) return sendFail(req, res, r.error);
      sendJson(res, 201, { data: r.value }, { ...NO_STORE, Location: `${ctx.prefix}/uploads/${String(r.value["id"])}` });
    },
    // POST /uploads/:id/parts { partNumbers: [1,2], sha256, size } -> 200 { parts: [{ partNumber, url, contentLength }] }
    async parts(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const body = await readJson(req, res);
      if (!body) return;
      const r = await uploads.signParts(ctx.user, idOf(ctx), body.value);
      if (!r.ok) return sendFail(req, res, r.error);
      sendJson(res, 200, { data: r.value }, NO_STORE);
    },
    // GET /uploads/:id -> state; for a multipart upload also what storage REALLY holds (uploadedParts / missingParts)
    async status(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const r = await uploads.status(ctx.user, idOf(ctx));
      if (!r.ok) return sendFail(req, res, r.error);
      sendJson(res, 200, { data: r.value }, NO_STORE);
    },
    // POST /uploads/:id/complete { parts: [{ partNumber, etag }] } (multipart) | {} (single). Repeating it is safe.
    async complete(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const body = await optionalJson(req, res);
      if (!body) return;
      const r = await uploads.complete(ctx.user, idOf(ctx), body.value);
      if (!r.ok) return sendFail(req, res, r.error);
      sendJson(res, 200, { data: toAssetJson(r.value) }, NO_STORE);
    },
    // DELETE /uploads/:id -> 204 (also when it was already aborted)
    async abort(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const r = await uploads.abort(ctx.user, idOf(ctx));
      if (!r.ok) return sendFail(req, res, r.error);
      res.writeHead(204, { ...NO_STORE, ...ignoredBodyHeaders(req) });
      res.end();
    },
    // GET /assets/:id/download -> 200 { url, expiresAt }: a short-lived signed GET for a READY asset the caller may read
    async download(req: IncomingMessage, res: ServerResponse, ctx: Authed): Promise<void> {
      const r = await uploads.download(ctx.user, idOf(ctx));
      if (!r.ok) return sendFail(req, res, r.error);
      sendJson(res, 200, { data: r.value }, NO_STORE);
    },
  };
}
