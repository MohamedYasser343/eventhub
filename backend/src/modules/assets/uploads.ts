import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { Actor, EventService } from "../events/service.ts";
import { NoSuchUploadError, PreconditionFailedError } from "../../storage/object-store.ts";
import type { ObjectStore } from "../../storage/object-store.ts";
import { log } from "../../observability/logger.ts";
import { EXTENSION, IMAGE_TYPES, inspectingStream } from "./image.ts";
import type { ImageType } from "./image.ts";
import type { Asset, AssetKind, PgAssetRepository } from "./repository.ts";
import { cleanFilename } from "./service.ts";

// Lecture 25: direct (presigned) uploads. The API is the CONTROL plane (authorize, persist intent, sign, verify, attach);
// the bytes travel client <-> storage (the DATA plane). Two shapes share one state machine on the `assets` table:
//   cover  mode "single"    : ONE signed PUT to a STAGING key; finalize copies it to a fresh final key and verifies THAT.
//   lab    mode "multipart" : a synthetic large object; signed per-part URLs, resume via ListParts, CompleteMultipartUpload.
//
// Replay protection (why staging): a presigned PUT is a bearer capability, reusable until it expires. If the client could
// PUT to the final key, it could overwrite verified bytes after verification. So the final key is NEVER signed for PUT:
// single uploads land on `staging/<uuid>`, are copied server-side to the final key (create-only), and the FINAL object is
// what gets verified. A multipart upload id is consumed by CompleteMultipartUpload, so its part URLs die with it.

export type Fail =
  | { kind: "not-found" | "forbidden" | "not-configured" | "quota" | "gone" }
  | { kind: "invalid" | "conflict" | "unprocessable"; code: string; errors?: { path: string; code: string }[] };
export type Out<T> = { ok: true; value: T } | { ok: false; error: Fail };
const fail = (error: Fail): { ok: false; error: Fail } => ({ ok: false, error });

export interface UploadSettings {
  coverMaxBytes: number;
  labMaxBytes: number;
  uploadUrlTtlSeconds: number;
  downloadUrlTtlSeconds: number;
  intentTtlSeconds: number;
  maxActive: number;
  /** How long a VERIFYING row is considered "being finalized by someone". After that a retry may take over. */
  leaseSeconds: number;
}
export interface UploadFaults {
  /** Test-only: runs right after storage completed the object, before the database step. Never wired from config. */
  afterStorageComplete?: () => Promise<void>;
}

const MIB = 1024 * 1024;
const MIN_PART = 8 * MIB; // default part size (the S3 floor is 5 MiB; the last part may be smaller)
const MAX_PARTS = 10_000;
const SHA256 = /^[0-9a-f]{64}$/;
const normEtag = (e: string): string => e.replace(/^W\//, "").replace(/"/g, "");

/** Smallest valid part size for a file: at least MIN_PART and at least ceil(size / 10,000), rounded up to whole MiB. */
export function planParts(size: number): { partSize: number; partCount: number } {
  const partSize = Math.max(MIN_PART, Math.ceil(size / MAX_PARTS / MIB) * MIB);
  return { partSize, partCount: Math.ceil(size / partSize) };
}
const partLength = (a: { partSize: number; partCount: number; expectedSize: number }, n: number): number =>
  n < a.partCount ? a.partSize : a.expectedSize - a.partSize * (a.partCount - 1);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const unknownKeys = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).filter((k) => !allowed.includes(k)).map((k) => ({ path: k, code: "unknown" }));

export class UploadService {
  constructor(
    private readonly events: EventService,
    private readonly assets: PgAssetRepository,
    private readonly store: ObjectStore | undefined,
    private readonly cfg: UploadSettings,
    private readonly faults: UploadFaults = {},
  ) {}

  // ------------------------------------------------------------------ POST /uploads/init
  async init(actor: Actor, input: unknown): Promise<Out<Record<string, unknown>>> {
    const store = this.store;
    if (!store) return fail({ kind: "not-configured" });
    if (!isObject(input)) return fail({ kind: "invalid", code: "body", errors: [{ path: "", code: "object-required" }] });
    const errors = unknownKeys(input, ["eventId", "kind", "filename", "contentType", "size", "sha256"]);
    const { eventId, kind, filename, contentType, size, sha256 } = input;
    if (!Number.isSafeInteger(eventId) || (eventId as number) < 1) errors.push({ path: "eventId", code: "positive-integer" });
    if (kind !== "cover" && kind !== "lab") errors.push({ path: "kind", code: "cover-or-lab" });
    if (!Number.isSafeInteger(size) || (size as number) < 1) errors.push({ path: "size", code: "positive-integer" });
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) errors.push({ path: "sha256", code: "hex-sha256" });
    if (filename !== undefined && typeof filename !== "string") errors.push({ path: "filename", code: "string" });
    if (typeof contentType !== "string") errors.push({ path: "contentType", code: "string" });
    if (errors.length > 0) return fail({ kind: "invalid", code: "body", errors });
    const k = kind as AssetKind, bytes = size as number, type = (contentType as string).toLowerCase();
    if (k === "cover") {
      if (!(IMAGE_TYPES as readonly string[]).includes(type)) return fail({ kind: "invalid", code: "body", errors: [{ path: "contentType", code: "unsupported-type" }] });
      if (bytes > this.cfg.coverMaxBytes) return fail({ kind: "invalid", code: "body", errors: [{ path: "size", code: "too-large" }] });
    } else {
      if (type !== "application/octet-stream") return fail({ kind: "invalid", code: "body", errors: [{ path: "contentType", code: "octet-stream-required" }] });
      if (bytes > this.cfg.labMaxBytes) return fail({ kind: "invalid", code: "body", errors: [{ path: "size", code: "too-large" }] });
    }
    const auth = await this.events.authorizeEdit(actor, eventId as number); // 404 / 403: same contract as lecture 24
    if (!auth.ok) return fail(auth.error.kind === "invalid" ? { kind: "unprocessable", code: "event" } : { kind: auth.error.kind });

    const id = randomUUID();
    const multipart = k === "lab";
    const plan = multipart ? planParts(bytes) : { partSize: null, partCount: null };
    const created = await this.assets.createDirect({
      eventId: eventId as number, ownerId: actor.id, kind: k, mode: multipart ? "multipart" : "single",
      objectKey: multipart ? `events/${eventId}/labs/${id}.bin` : `events/${eventId}/covers/${id}.${EXTENSION[type as ImageType]}`,
      stagingKey: multipart ? null : `staging/${id}`,
      filename: cleanFilename(typeof filename === "string" ? filename : null),
      expected: { size: bytes, sha256: sha256 as string, type }, partSize: plan.partSize, partCount: plan.partCount,
      ttlSeconds: this.cfg.intentTtlSeconds, maxActive: this.cfg.maxActive,
    });
    if (!created.ok) return fail({ kind: "quota" });
    const asset = created.asset;
    try {
      const urlExpiresAt = new Date(Date.now() + this.cfg.uploadUrlTtlSeconds * 1000).toISOString();
      if (!multipart) {
        const url = await store.presignPut(asset.stagingKey!, { ttlSeconds: this.cfg.uploadUrlTtlSeconds, contentType: type, contentLength: bytes });
        return { ok: true, value: { ...view(asset), urlExpiresAt, upload: { method: "PUT", url, headers: { "Content-Type": type } } } };
      }
      const uploadId = await store.createMultipart(asset.objectKey, type);
      await this.assets.setUploadId(asset.id, uploadId);
      return { ok: true, value: { ...view(asset), partSize: plan.partSize, partCount: plan.partCount } };
    } catch (e) {
      await this.assets.markFailed(asset.id, "init-failed").catch(() => undefined); // best effort; reconciliation expires it otherwise
      throw e;
    }
  }

  // ------------------------------------------------------------------ POST /uploads/:id/parts
  async signParts(actor: Actor, id: number, input: unknown): Promise<Out<Record<string, unknown>>> {
    const loaded = await this.load(actor, id);
    if (!loaded.ok) return loaded;
    const a = loaded.value;
    if (a.mode !== "multipart") return fail({ kind: "conflict", code: "NOT_MULTIPART" });
    if (a.status !== "PENDING") return fail({ kind: "conflict", code: "WRONG_STATE" });
    if (a.expiresAt.getTime() <= Date.now()) return fail({ kind: "gone" });
    if (!isObject(input)) return fail({ kind: "invalid", code: "body", errors: [{ path: "", code: "object-required" }] });
    const errors = unknownKeys(input, ["partNumbers", "sha256", "size"]);
    const nums = input["partNumbers"];
    if (!Array.isArray(nums) || nums.length < 1 || nums.length > 20 || !nums.every((n) => Number.isSafeInteger(n) && n >= 1 && n <= a.partCount!)) errors.push({ path: "partNumbers", code: `1-20 integers within 1..${a.partCount}` });
    if (errors.length > 0) return fail({ kind: "invalid", code: "body", errors });
    // File identity: the client must present the SAME file it announced at init. A resume with a different file would
    // otherwise splice foreign parts into this object (the final checksum would still catch it, but only at the very end).
    if (input["sha256"] !== a.expectedSha256 || input["size"] !== a.expectedSize) return fail({ kind: "conflict", code: "FILE_MISMATCH" });
    const spec = { partSize: a.partSize!, partCount: a.partCount!, expectedSize: a.expectedSize! };
    const parts = await Promise.all(
      [...new Set(nums as number[])].sort((x, y) => x - y).map(async (n) => {
        const contentLength = partLength(spec, n);
        return { partNumber: n, contentLength, url: await this.store!.presignUploadPart(a.objectKey, a.uploadId!, n, { ttlSeconds: this.cfg.uploadUrlTtlSeconds, contentLength }) };
      }),
    );
    return { ok: true, value: { parts, urlExpiresAt: new Date(Date.now() + this.cfg.uploadUrlTtlSeconds * 1000).toISOString() } };
  }

  // ------------------------------------------------------------------ GET /uploads/:id
  async status(actor: Actor, id: number): Promise<Out<Record<string, unknown>>> {
    const loaded = await this.load(actor, id);
    if (!loaded.ok) return loaded;
    const a = loaded.value;
    const base: Record<string, unknown> = { ...view(a), failureReason: a.failureReason };
    if (a.status !== "PENDING" || !this.store) return { ok: true, value: base };
    if (a.mode === "multipart") {
      // The database knows the PLAN; only the store knows which parts really arrived. Ask it (reconciliation on resume).
      const stored = a.uploadId ? await this.store.listParts(a.objectKey, a.uploadId).catch((e) => { if (e instanceof NoSuchUploadError) return []; throw e; }) : [];
      const have = new Map(stored.map((p) => [p.partNumber, p]));
      const missing = Array.from({ length: a.partCount! }, (_, i) => i + 1).filter((n) => !have.has(n) || have.get(n)!.size !== partLength({ partSize: a.partSize!, partCount: a.partCount!, expectedSize: a.expectedSize! }, n));
      return { ok: true, value: { ...base, partSize: a.partSize, partCount: a.partCount, uploadedParts: stored.map((p) => ({ partNumber: p.partNumber, size: p.size, etag: p.etag })), missingParts: missing } };
    }
    if (a.mode === "single") return { ok: true, value: { ...base, uploaded: (await this.store.head(a.stagingKey!)) !== undefined } };
    return { ok: true, value: base };
  }

  // ------------------------------------------------------------------ POST /uploads/:id/complete
  // Idempotent and crash-tolerant: READY returns the same asset (no second attachment); a finalize that died half-way
  // (its lease expired) is TAKEN OVER and re-verifies the expected object instead of re-uploading or blindly recreating it.
  async complete(actor: Actor, id: number, input: unknown): Promise<Out<Asset>> {
    const store = this.store;
    const loaded = await this.load(actor, id);
    if (!loaded.ok) return loaded;
    let a = loaded.value;
    if (!store) return fail({ kind: "not-configured" });
    if (a.status === "READY") return { ok: true, value: a };
    if (a.mode === "proxied") return fail({ kind: "conflict", code: "NOT_DIRECT" });
    if (a.status !== "PENDING" && a.status !== "VERIFYING") return fail({ kind: "conflict", code: "WRONG_STATE" });

    // 1) For a first-time multipart finalize, check the client's part list against what storage really holds. A wrong or
    //    missing part is the CLIENT's problem to fix (422, nothing changes) and must not burn the upload.
    let clientParts: { partNumber: number; etag: string }[] = [];
    if (a.mode === "multipart") {
      const parsed = parsePartList(input, a.partCount!);
      if (!parsed.ok && a.status === "PENDING") return fail(parsed.error);
      if (parsed.ok) clientParts = parsed.value;
      if (a.status === "PENDING") {
        const bad = await this.checkParts(a, clientParts);
        if (bad) return fail({ kind: "unprocessable", code: bad });
      }
    }
    // 2) Claim. Only one concurrent finalize (and never an abort) can hold the row.
    const claimed = await this.assets.claimFinalize(a.id, this.cfg.leaseSeconds);
    if (!claimed) {
      const now = await this.assets.get(a.id);
      if (now?.status === "READY") return { ok: true, value: now };
      if (now?.status === "PENDING" && now.expiresAt.getTime() <= Date.now()) {
        await this.discard(now, "expired");
        return fail({ kind: "gone" });
      }
      return fail({ kind: "conflict", code: now?.status === "VERIFYING" ? "IN_PROGRESS" : "WRONG_STATE" });
    }
    a = claimed;

    // 3) Make the FINAL object exist (idempotently).
    try {
      if (a.mode === "single") {
        const staged = await store.head(a.stagingKey!);
        const final = await store.head(a.objectKey);
        if (!final) {
          if (!staged) return this.reject(a, "no-upload");
          if (staged.size !== a.expectedSize) return this.reject(a, "size-mismatch");
          try {
            await store.copy(a.stagingKey!, a.objectKey, { createOnly: true }); // server-side; never overwrites
          } catch (e) {
            if (!(e instanceof PreconditionFailedError)) throw e; // the final key already exists: a previous attempt got here
          }
        }
      } else if (!(await store.head(a.objectKey))) {
        try {
          await store.completeMultipart(a.objectKey, a.uploadId!, clientParts);
        } catch (e) {
          // NoSuchUpload alone proves nothing: the upload may have COMPLETED on an earlier attempt whose answer we never saw.
          if (!(e instanceof NoSuchUploadError) || !(await store.head(a.objectKey))) {
            if (e instanceof NoSuchUploadError) return this.reject(a, "upload-gone");
            throw e; // unavailable/ambiguous: leave VERIFYING; the lease lets a retry re-check the expected object
          }
        }
      }
      await this.faults.afterStorageComplete?.();

      // 4) Verify the FINAL object's real bytes (never the staging object, never the client's say-so).
      const v = await this.verifyFinal(a);
      if (!v.ok) return this.reject(a, v.code);

      // 5) Attach. Failure here leaves VERIFYING (no compensation: the verified object is exactly what a retry will re-verify).
      if (a.kind === "cover") {
        const attached = await this.assets.attachCover(a.id, a.eventId, { sizeBytes: v.bytes, sha256: v.sha256, contentType: a.expectedType! });
        if (!attached.ok) return this.reject(a, attached.reason);
        if (attached.previous) await this.retire(attached.previous);
        await this.dropStaging(a);
        return { ok: true, value: attached.asset };
      }
      const ready = await this.assets.markReady(a.id, { sizeBytes: v.bytes, sha256: v.sha256, contentType: a.expectedType! });
      if (!ready) return fail({ kind: "conflict", code: "WRONG_STATE" });
      return { ok: true, value: ready };
    } catch (e) {
      log("warn", "uploads.finalize_interrupted", { assetId: a.id, error: e instanceof Error ? e.name : "unknown" });
      throw e;
    }
  }

  // ------------------------------------------------------------------ DELETE /uploads/:id
  async abort(actor: Actor, id: number): Promise<Out<Asset>> {
    const loaded = await this.load(actor, id);
    if (!loaded.ok) return loaded;
    const a = loaded.value;
    if (a.status === "ABORTED") return { ok: true, value: a }; // idempotent
    if (a.status !== "PENDING") return fail({ kind: "conflict", code: a.status === "VERIFYING" ? "IN_PROGRESS" : "WRONG_STATE" });
    const won = await this.assets.abort(a.id); // loses to a finalize that claimed the row first
    if (!won) return fail({ kind: "conflict", code: "IN_PROGRESS" });
    await this.cleanupObjects(won); // best effort; the ABORTED row lets reconciliation finish a failed cleanup
    return { ok: true, value: won };
  }

  // ------------------------------------------------------------------ GET /assets/:id/download
  async download(actor: Actor, id: number): Promise<Out<Record<string, unknown>>> {
    if (!this.store) return fail({ kind: "not-configured" });
    const a = await this.assets.get(id);
    if (!a || a.status !== "READY") return fail({ kind: "not-found" });
    // Covers belong to public events (existing rule), so any authenticated user may read them. Everything else is private.
    if (a.kind !== "cover" && actor.role !== "admin" && a.ownerId !== actor.id) return fail({ kind: "not-found" });
    const url = await this.store.presignGet(a.objectKey, {
      ttlSeconds: this.cfg.downloadUrlTtlSeconds,
      contentType: a.contentType ?? "application/octet-stream",
      disposition: a.kind === "cover" ? "inline" : "attachment",
    });
    return { ok: true, value: { id: a.id, method: "GET", url, expiresAt: new Date(Date.now() + this.cfg.downloadUrlTtlSeconds * 1000).toISOString(), size: a.sizeBytes, sha256: a.sha256, contentType: a.contentType } };
  }

  // ------------------------------------------------------------------ internals
  // Owner or admin only. A non-owner gets 404, not 403: asset ids are sequential, so 403 would confirm that they exist.
  private async load(actor: Actor, id: number): Promise<Out<Asset>> {
    const a = await this.assets.get(id);
    if (!a || (actor.role !== "admin" && a.ownerId !== actor.id)) return fail({ kind: "not-found" });
    return { ok: true, value: a };
  }

  private async checkParts(a: Asset, client: { partNumber: number; etag: string }[]): Promise<string | undefined> {
    const stored = await this.store!.listParts(a.objectKey, a.uploadId!).catch((e) => { if (e instanceof NoSuchUploadError) return undefined; throw e; });
    if (!stored) return "upload-gone";
    const have = new Map(stored.map((p) => [p.partNumber, p]));
    const spec = { partSize: a.partSize!, partCount: a.partCount!, expectedSize: a.expectedSize! };
    for (const c of client) {
      const s = have.get(c.partNumber);
      if (!s) return "missing-part";
      if (normEtag(s.etag) !== normEtag(c.etag)) return "etag-mismatch";
      if (s.size !== partLength(spec, c.partNumber)) return "part-size-mismatch";
    }
    return undefined;
  }

  // Re-reads the whole object (bounded: labMaxBytes) in a fixed-memory stream. This is the one place the API touches bytes
  // on the direct path, and it only READS: nothing is written back out.
  private async verifyFinal(a: Asset): Promise<{ ok: true; bytes: number; sha256: string } | { ok: false; code: string }> {
    const head = await this.store!.head(a.objectKey);
    if (!head) return { ok: false, code: "object-missing" };
    if (head.size !== a.expectedSize) return { ok: false, code: "size-mismatch" };
    const obj = await this.store!.get(a.objectKey);
    if (!obj) return { ok: false, code: "object-missing" };
    const inspect = inspectingStream(a.expectedSize! + 1);
    await pipeline(obj.body, inspect.stream, async (src) => { for await (const _ of src) { /* drain: hashing happens in the Transform */ } });
    const r = inspect.result();
    if (r.bytes !== a.expectedSize) return { ok: false, code: "size-mismatch" };
    if (r.sha256 !== a.expectedSha256) return { ok: false, code: "checksum-mismatch" };
    if (a.kind === "cover") {
      if (!r.sniffed.ok) return { ok: false, code: r.sniffed.reason };
      if (r.sniffed.type !== a.expectedType) return { ok: false, code: "type-mismatch" };
    }
    return { ok: true, bytes: r.bytes, sha256: r.sha256 };
  }

  private async reject(a: Asset, code: string): Promise<Out<never>> {
    await this.discard(a, code);
    return fail({ kind: "unprocessable", code });
  }
  private async discard(a: Asset, reason: string): Promise<void> {
    await this.assets.markFailed(a.id, reason).catch(() => log("warn", "assets.cleanup_deferred", { step: "mark-failed", assetId: a.id }));
    await this.cleanupObjects(a);
  }
  private async cleanupObjects(a: Asset): Promise<void> {
    const store = this.store;
    if (!store) return;
    const step = async (name: string, fn: () => Promise<void>) => fn().catch(() => log("warn", "assets.cleanup_deferred", { step: name, assetId: a.id }));
    if (a.uploadId) await step("abort-multipart", () => store.abortMultipart(a.objectKey, a.uploadId!));
    await step("delete-object", () => store.delete(a.objectKey));
    await this.dropStaging(a);
  }
  private async dropStaging(a: Asset): Promise<void> {
    if (a.stagingKey) await this.store?.delete(a.stagingKey).catch(() => log("warn", "assets.cleanup_deferred", { step: "delete-staging", assetId: a.id }));
  }
  private async retire(previous: { id: number; objectKey: string }): Promise<void> {
    try {
      await this.store?.delete(previous.objectKey);
      await this.assets.deleteRow(previous.id);
    } catch {
      log("warn", "assets.cleanup_deferred", { step: "retire-previous", assetId: previous.id });
    }
  }
}

function view(a: Asset): Record<string, unknown> {
  return { id: a.id, eventId: a.eventId, kind: a.kind, mode: a.mode, status: a.status, contentType: a.status === "READY" ? a.contentType : a.expectedType, size: a.status === "READY" ? a.sizeBytes : a.expectedSize, sha256: a.status === "READY" ? a.sha256 : a.expectedSha256, filename: a.originalFilename, expiresAt: a.expiresAt.toISOString() };
}

function parsePartList(input: unknown, partCount: number): { ok: true; value: { partNumber: number; etag: string }[] } | { ok: false; error: Fail } {
  const bad = (code: string): { ok: false; error: Fail } => ({ ok: false, error: { kind: "invalid", code: "body", errors: [{ path: "parts", code }] } });
  if (!isObject(input) || !Array.isArray(input["parts"])) return bad("array-required");
  const list = input["parts"] as unknown[];
  if (list.length !== partCount) return bad(`exactly ${partCount} parts required`); // the part PLAN is fixed at init
  const seen = new Set<number>();
  const out: { partNumber: number; etag: string }[] = [];
  for (const p of list) {
    if (!isObject(p) || !Number.isSafeInteger(p["partNumber"]) || typeof p["etag"] !== "string" || p["etag"].length < 1 || p["etag"].length > 128) return bad("partNumber+etag");
    const n = p["partNumber"] as number;
    if (n < 1 || n > partCount || seen.has(n)) return bad("partNumber-range-or-duplicate");
    seen.add(n);
    out.push({ partNumber: n, etag: p["etag"] });
  }
  return { ok: true, value: out.sort((x, y) => x.partNumber - y.partNumber) };
}
