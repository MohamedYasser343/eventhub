import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import type { Actor, EventService } from "../events/service.ts";
import type { EventError } from "../events/service.ts";
import type { ObjectStore, ObjectBody } from "../../storage/object-store.ts";
import { log } from "../../observability/logger.ts";
import { EXTENSION, IMAGE_TYPES, inspectingStream, UploadRejected } from "./image.ts";
import type { ImageType, SniffFailure } from "./image.ts";
import type { Asset, PgAssetRepository } from "./repository.ts";

export type CoverError =
  | EventError
  | { kind: "not-configured" }
  | { kind: "length-required" } // 411: no Content-Length (chunked): the size is unknown before the bytes arrive
  | { kind: "too-large"; max: number } // 413
  | { kind: "unsupported-type" } // 415
  | { kind: "rejected"; code: SniffFailure | "length-mismatch" | "type-mismatch" | "storage-mismatch" } // 422: the BYTES are not an acceptable image
  | { kind: "aborted" } // the client went away mid-upload: nothing to answer
  | { kind: "conflict" }; // the event vanished or the asset was moved by another actor
export type CoverOutcome<T> = { ok: true; value: T } | { ok: false; error: CoverError };
const fail = (error: CoverError): { ok: false; error: CoverError } => ({ ok: false, error });

export interface CoverUpload {
  body: Readable;
  /** Parsed Content-Length, or undefined when the request is chunked / has none. */
  contentLength: number | undefined;
  declaredType: string | undefined;
  filename: string | null;
  signal?: AbortSignal;
}

const INTENT_TTL_SECONDS = 15 * 60; // a PENDING/VERIFYING row older than this is abandoned work (reconciliation)

// Lecture 24. Orchestrates two systems that share NO transaction (object storage and PostgreSQL), so every
// step is ordered to leave a recoverable state if the process dies right after it:
//   1. authorize (before any body byte is read)      -> nothing exists yet
//   2. INSERT asset PENDING (intent, unique key)     -> a crash leaves a PENDING row, no object: harmless
//   3. stream bytes to the store (bounded, counted)  -> a crash leaves an object + PENDING row: reconcilable
//   4. verify the ACTUAL bytes + HEAD the object     -> reject => FAILED + delete the object
//   5. one DB transaction: READY + repoint the cover -> only now can anyone be served the file
//   6. delete the previous cover's object (after COMMIT, best effort; the row says REPLACED until it is gone)
export class CoverService {
  constructor(
    private readonly events: EventService,
    private readonly assets: PgAssetRepository,
    private readonly store: ObjectStore | undefined,
    private readonly maxBytes: number,
  ) {}

  get configured(): boolean {
    return this.store !== undefined;
  }

  async upload(actor: Actor, eventId: number, up: CoverUpload): Promise<CoverOutcome<Asset>> {
    const auth = await this.events.authorizeEdit(actor, eventId); // 404 / 403 BEFORE any storage or body work
    if (!auth.ok) return fail(auth.error);
    const store = this.store;
    if (!store) return fail({ kind: "not-configured" });
    if (up.contentLength === undefined) return fail({ kind: "length-required" });
    if (up.contentLength > this.maxBytes) return fail({ kind: "too-large", max: this.maxBytes });
    if (up.contentLength === 0) return fail({ kind: "rejected", code: "empty" });
    const declared = up.declaredType?.split(";")[0]?.trim().toLowerCase();
    if (!declared || !(IMAGE_TYPES as readonly string[]).includes(declared)) return fail({ kind: "unsupported-type" });

    const key = `events/${eventId}/covers/${randomUUID()}.${EXTENSION[declared as ImageType]}`;
    const asset = await this.assets.createPending(eventId, actor.id, key, cleanFilename(up.filename), INTENT_TTL_SECONDS);

    // ---- stream: request -> inspector -> object store, abortable from either side
    const inspect = inspectingStream(this.maxBytes);
    const ac = new AbortController();
    const onClientGone = () => ac.abort();
    up.signal?.addEventListener("abort", onClientGone);
    let failure: unknown;
    const piped = pipeline(up.body, inspect.stream).catch((e: unknown) => {
      failure ??= e;
      ac.abort(); // stop the PUT: never leave a half-fed upload hanging
    });
    try {
      await store.put(key, inspect.stream, { contentLength: up.contentLength, contentType: declared, signal: ac.signal });
    } catch (e) {
      failure ??= e;
    }
    await piped;
    up.signal?.removeEventListener("abort", onClientGone);

    if (failure !== undefined) {
      await this.discard(asset, "upload-failed");
      if (failure instanceof UploadRejected) {
        return failure.code === "too-large" ? fail({ kind: "too-large", max: this.maxBytes }) : fail({ kind: "rejected", code: failure.code });
      }
      if (up.signal?.aborted) return fail({ kind: "aborted" });
      throw failure; // storage outage -> StorageUnavailableError -> 503 at the error boundary; anything else -> 500
    }

    // ---- verify the actual bytes, not the headers
    const seen = inspect.result();
    const reject = async (code: Extract<CoverError, { kind: "rejected" }>["code"]) => {
      await this.discard(asset, code);
      return fail({ kind: "rejected", code });
    };
    if (seen.bytes !== up.contentLength) return reject("length-mismatch");
    if (!seen.sniffed.ok) return reject(seen.sniffed.reason);
    if (seen.sniffed.type !== declared) return reject("type-mismatch");
    let stored;
    try {
      stored = await store.head(key); // independent confirmation from the store, not from our own counters
    } catch (e) {
      await this.discard(asset, "head-failed");
      throw e;
    }
    if (!stored || stored.size !== seen.bytes) return reject("storage-mismatch");
    if (!(await this.assets.markVerifying(asset.id))) return fail({ kind: "conflict" });

    // ---- attach: the only step that makes the file visible
    let attached;
    try {
      attached = await this.assets.attachCover(asset.id, eventId, { sizeBytes: seen.bytes, sha256: seen.sha256, contentType: seen.sniffed.type });
    } catch (e) {
      // DB failure AFTER the bytes were stored. Compensate (best effort); if even that fails the row stays
      // VERIFYING and the reconciler reclaims it once expires_at passes. The old cover was never touched.
      await this.discard(asset, "attach-failed");
      throw e;
    }
    if (!attached.ok) {
      await this.discard(asset, attached.reason);
      return fail({ kind: "conflict" });
    }
    if (attached.previous) await this.retire(attached.previous);
    return { ok: true, value: attached.asset };
  }

  // Public read of the current cover: only a READY row is ever served.
  async cover(eventId: number): Promise<CoverOutcome<{ asset: Asset; open: (signal?: AbortSignal) => Promise<ObjectBody | undefined> }>> {
    if (!this.store) return fail({ kind: "not-configured" });
    const asset = await this.assets.coverOf(eventId);
    if (!asset) return fail({ kind: "not-found" });
    const store = this.store;
    return { ok: true, value: { asset, open: (signal) => store.get(asset.objectKey, signal ? { signal } : {}) } };
  }

  // Best-effort compensation. Each step is allowed to fail on its own: whatever is left behind is a FAILED /
  // expired row plus possibly an object, which reconcile() reclaims. Nothing here may throw to the caller.
  private async discard(asset: Asset, reason: string): Promise<void> {
    try {
      await this.assets.markFailed(asset.id, reason);
    } catch {
      log("warn", "assets.cleanup_deferred", { step: "mark-failed", assetId: asset.id });
    }
    try {
      await this.store?.delete(asset.objectKey);
    } catch {
      log("warn", "assets.cleanup_deferred", { step: "delete-object", assetId: asset.id });
    }
  }

  private async retire(previous: { id: number; objectKey: string }): Promise<void> {
    try {
      await this.store?.delete(previous.objectKey);
      await this.assets.deleteRow(previous.id);
    } catch {
      log("warn", "assets.cleanup_deferred", { step: "retire-previous", assetId: previous.id }); // row stays REPLACED -> reconcile
    }
  }
}

// The display name is metadata only (never part of a key). Strip path parts and control characters, bound it.
export function cleanFilename(raw: string | null): string | null {
  if (raw === null) return null;
  // eslint-disable-next-line no-control-regex
  const base = raw.replace(/[\u0000-\u001f\u007f]/g, "").split(/[\\/]/).pop()?.trim() ?? "";
  return base === "" ? null : base.slice(0, 200);
}
