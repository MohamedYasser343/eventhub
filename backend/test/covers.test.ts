import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { Readable } from "node:stream";
import { pool } from "../src/db/pool.ts";
import { PgEventRepository } from "../src/modules/events/repository.ts";
import { EventService } from "../src/modules/events/service.ts";
import { PgAssetRepository } from "../src/modules/assets/repository.ts";
import { CoverService } from "../src/modules/assets/service.ts";
import { reconcileAssets } from "../src/modules/assets/reconcile.ts";
import { PreconditionFailedError, S3ObjectStore, StorageUnavailableError } from "../src/storage/object-store.ts";
import type { ObjectStore } from "../src/storage/object-store.ts";
import { createErrorBoundary } from "../src/http/error-boundary.ts";
import { parseStorageConfig } from "../src/config.ts";
import { useServer, userToken } from "./helpers.ts";
import { clearStorage, keysUnder, makeJpeg, makePng, makeWebp, sha256, storageEnabled, store } from "./assets-fixtures.ts";

const api = useServer({ asAdmin: false });
const skip = storageEnabled ? false : "TEST_S3_ENDPOINT is not set (no object storage for tests)";
const MAX = 5 * 1024 * 1024;

const put = (path: string, token: string | null, body: Buffer | string | null, type: string | null = "image/png", extra: Record<string, string> = {}) =>
  fetch(`${api.base}${path}`, {
    method: "PUT",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(type ? { "Content-Type": type } : {}), "X-Test-Anon": "1", ...extra },
    ...(body === null ? {} : { body: body as never }),
  });
const getCover = (id: number, headers: Record<string, string> = {}) => fetch(`${api.base}/api/v1/events/${id}/cover`, { headers: { "X-Test-Anon": "1", ...headers } });
const rows = async (where = "TRUE") => (await pool.query<{ id: number; status: string; object_key: string; failure_reason: string | null; event_id: number }>(`SELECT id, status, object_key, failure_reason, event_id FROM assets WHERE ${where} ORDER BY id`)).rows;

async function organizerWithEvent() {
  const org = await userToken(api.base, "organizer");
  const res = await fetch(`${api.base}/api/v1/events`, { method: "POST", headers: { Authorization: `Bearer ${org.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Synthetic Cover Fest", seats: 50 }) });
  const event = (await res.json()) as { id: number };
  return { org, eventId: event.id, path: `/api/v1/events/${event.id}/cover` };
}

describe("lecture 24: event cover in object storage", { skip }, () => {
  before(async () => { await clearStorage(); });
  beforeEach(async () => { await clearStorage(); await pool.query("DELETE FROM assets"); });
  after(async () => { await clearStorage(); });

  test("organizer uploads a cover; bytes live in object storage; the DB holds the KEY and metadata only; GET returns identical bytes", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const png = makePng(32, 24, 2000);
    const res = await put(path, org.token, png, "image/png", { "X-Filename": "../../etc/My Cover.png" });
    assert.equal(res.status, 201);
    const { data } = (await res.json()) as { data: { id: number; status: string; sha256: string; size: number; contentType: string; filename: string } };
    assert.equal(data.status, "READY");
    assert.equal(data.sha256, sha256(png));
    assert.equal(data.size, png.length);
    assert.equal(data.filename, "My Cover.png", "path parts of the client's name are stripped; it is display metadata only");
    assert.match(res.headers.get("location") ?? "", /\/events\/\d+\/cover$/);

    const [row] = await rows();
    assert.equal(row!.status, "READY");
    assert.match(row!.object_key, new RegExp(`^events/${eventId}/covers/[0-9a-f-]{36}\\.png$`), "server-generated unique key, never the client's name");
    const cols = (await pool.query("SELECT * FROM assets")).rows[0] as Record<string, unknown>;
    assert.doesNotMatch(JSON.stringify(cols), /X-Amz|https?:\/\/|secret/i, "no URL, signature or secret is ever persisted");

    const stored = await store().get(row!.object_key);
    const bytes: Buffer[] = [];
    for await (const c of stored!.body) bytes.push(c as Buffer);
    assert.equal(sha256(Buffer.concat(bytes)), sha256(png), "the bytes are really in object storage");

    const got = await getCover(eventId);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.equal(got.headers.get("etag"), `"${sha256(png)}"`);
    assert.equal(sha256(Buffer.from(await got.arrayBuffer())), sha256(png), "byte integrity end to end");
    const again = await getCover(eventId, { "If-None-Match": `"${sha256(png)}"` });
    assert.equal(again.status, 304);
    const head = await fetch(`${api.base}/api/v1/events/${eventId}/cover`, { method: "HEAD", headers: { "X-Test-Anon": "1" } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(png.length));
  });

  test("JPEG and WebP covers are accepted too; the served type comes from the verified bytes", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    assert.equal((await put(path, org.token, makeJpeg(), "image/jpeg")).status, 201);
    assert.equal((await getCover(eventId)).headers.get("content-type"), "image/jpeg");
    assert.equal((await put(path, org.token, makeWebp(), "image/webp")).status, 201);
    assert.equal((await getCover(eventId)).headers.get("content-type"), "image/webp");
  });

  test("unauthenticated, attendee, wrong-owner and unknown-event requests are rejected with ZERO storage or asset side effects", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const other = await userToken(api.base, "organizer");
    const attendee = await userToken(api.base, "attendee");
    const png = makePng();
    assert.equal((await put(path, null, png)).status, 401);
    assert.equal((await put(path, "garbage-token", png)).status, 401);
    assert.equal((await put(path, attendee.token, png)).status, 403);
    assert.equal((await put(path, other.token, png)).status, 403);
    assert.equal((await put(`/api/v1/events/99999/cover`, org.token, png)).status, 404);
    assert.equal((await rows()).length, 0, "no asset row was created");
    assert.deepEqual(await keysUnder(), [], "no object was written");
    assert.equal((await getCover(eventId)).status, 404, "no cover yet");
  });

  test("rejections use the ACTUAL bytes: empty, chunked, oversize, wrong type, renamed text, truncated, mismatched, huge dimensions", async () => {
    const { org, path } = await organizerWithEvent();
    const png = makePng();
    // -- rejected before any byte is read: no row, no object
    const empty = await put(path, org.token, Buffer.alloc(0));
    assert.equal(empty.status, 422);
    assert.equal(((await empty.json()) as { code: string }).code, "empty");
    assert.equal((await put(path, org.token, makePng(8, 8, MAX + 10))).status, 413);
    assert.equal((await put(path, org.token, png, "text/plain")).status, 415);
    assert.equal((await put(path, org.token, png, null)).status, 415);
    // chunked (no Content-Length): a streamed body without a length is refused with 411
    const chunked = await fetch(`${api.base}${path}`, { method: "PUT", headers: { Authorization: `Bearer ${org.token}`, "Content-Type": "image/png", "X-Test-Anon": "1" }, body: Readable.toWeb(Readable.from([png])) as never, duplex: "half" } as RequestInit);
    assert.equal(chunked.status, 411);
    assert.equal((await rows()).length, 0);
    assert.deepEqual(await keysUnder(), []);
    // -- rejected after streaming, from the bytes: FAILED row, object deleted
    const cases: [string, Buffer, string, string][] = [
      ["declared png, bytes are text", Buffer.from("<html><script>alert(1)</script></html>"), "image/png", "unsupported-type"],
      ["valid start, truncated (no IEND)", png.subarray(0, png.length - 8), "image/png", "truncated"],
      ["jpeg bytes declared as png", makeJpeg(), "image/png", "type-mismatch"],
      ["dimensions beyond the limit", makePng(9000, 9000), "image/png", "too-large-dimensions"],
    ];
    for (const [label, body, type, code] of cases) {
      const r = await put(path, org.token, body, type);
      assert.equal(r.status, 422, label);
      assert.equal(((await r.json()) as { code: string }).code, code, label);
    }
    const all = await rows();
    assert.equal(all.length, cases.length);
    assert.ok(all.every((r) => r.status === "FAILED"), "every rejected upload is FAILED, never READY");
    assert.deepEqual(await keysUnder(), [], "the stored bytes of every rejected upload were deleted");
  });

  test("two uploads with the same original filename never collide; a replacement removes the old object and keeps ONE active cover", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const a = makePng(10, 10, 100), b = makePng(11, 11, 100);
    assert.equal((await put(path, org.token, a, "image/png", { "X-Filename": "cover.png" })).status, 201);
    const firstKeys = await keysUnder();
    assert.equal(firstKeys.length, 1);
    assert.equal((await put(path, org.token, b, "image/png", { "X-Filename": "cover.png" })).status, 201);
    const keys = await keysUnder();
    assert.equal(keys.length, 1, "the replaced object is gone");
    assert.notEqual(keys[0], firstKeys[0], "same filename, different key");
    assert.equal(sha256(Buffer.from(await (await getCover(eventId)).arrayBuffer())), sha256(b));
    assert.deepEqual((await rows()).map((r) => r.status), ["READY"], "the REPLACED row was reclaimed");
  });

  test("a FAILED replacement leaves the existing cover fully usable", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const good = makePng(12, 12, 500);
    assert.equal((await put(path, org.token, good)).status, 201);
    assert.equal((await put(path, org.token, Buffer.from("not an image at all"))).status, 422);
    assert.equal((await put(path, org.token, makePng().subarray(0, 40))).status, 422);
    const got = await getCover(eventId);
    assert.equal(got.status, 200);
    assert.equal(sha256(Buffer.from(await got.arrayBuffer())), sha256(good));
    assert.equal((await keysUnder()).length, 1, "only the active cover's object remains");
  });

  test("concurrent replacements: exactly one READY cover remains, it is served, and the winner's object is never deleted", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const images = Array.from({ length: 8 }, (_, i) => makePng(10 + i, 10 + i, 200));
    const responses = await Promise.all(images.map((img) => put(path, org.token, img)));
    assert.ok(responses.every((r) => r.status === 201), "every request succeeds");
    const ready = await rows("status = 'READY'");
    assert.equal(ready.length, 1, "at most one active cover");
    const pointer = (await pool.query<{ cover_asset_id: number }>("SELECT cover_asset_id FROM events WHERE id = $1", [eventId])).rows[0]!.cover_asset_id;
    assert.equal(pointer, ready[0]!.id, "the event points at the READY asset");
    assert.deepEqual(await keysUnder(), [ready[0]!.object_key], "the winner's object exists and is the ONLY one left");
    const served = sha256(Buffer.from(await (await getCover(eventId)).arrayBuffer()));
    assert.ok(images.map(sha256).includes(served), "the served bytes are one of the uploaded images, intact");
  });

  test("the event representation and its ETag are unchanged by a cover (cache contract preserved)", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const before = await fetch(`${api.base}/api/v1/events/${eventId}`, { headers: { "X-Test-Anon": "1" } });
    const etagBefore = before.headers.get("etag");
    const bodyBefore = await before.json();
    assert.equal((await put(path, org.token, makePng())).status, 201);
    const after = await fetch(`${api.base}/api/v1/events/${eventId}`, { headers: { "X-Test-Anon": "1" } });
    assert.equal(after.headers.get("etag"), etagBefore);
    assert.deepEqual(await after.json(), bodyBefore, "cover metadata is not part of the cached event JSON, so nothing needs invalidating");
  });

  test("client disconnect mid-upload: the PUT is aborted, the row is FAILED, no object is left, the server keeps serving", async () => {
    const { org, eventId, path } = await organizerWithEvent();
    const png = makePng(16, 16, 400_000);
    const port = Number(new URL(api.base).port);
    await new Promise<void>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write(`PUT ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${org.token}\r\nContent-Type: image/png\r\nContent-Length: ${png.length}\r\n\r\n`);
        sock.write(png.subarray(0, 100_000), () => setTimeout(() => { sock.destroy(); resolve(); }, 100));
      });
      sock.on("error", () => resolve());
    });
    for (let i = 0; i < 50 && (await rows("status = 'FAILED'")).length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const all = await rows();
    assert.equal(all.length, 1);
    assert.equal(all[0]!.status, "FAILED");
    assert.deepEqual(await keysUnder(), [], "no half-written object survives");
    assert.equal((await fetch(`${api.base}/health`)).status, 200, "the process is unaffected");
    assert.equal((await getCover(eventId)).status, 404);
  });
});

// ---------- failure injection (service level: real PostgreSQL, real object store, injected faults) ----------
describe("lecture 24: failure between object storage and PostgreSQL", { skip }, () => {
  const events = new EventService(new PgEventRepository(pool));
  let admin = { id: 0, role: "admin" as const }; // id is set to a real user in before()
  const body = (b: Buffer) => ({ body: Readable.from([b]), contentLength: b.length, declaredType: "image/png", filename: "f.png" });
  let eventId = 0;
  before(async () => {
    await clearStorage();
    await pool.query("DELETE FROM assets");
    const owner = await userToken(api.base, "organizer");
    admin = { id: owner.id, role: "admin" as const };
    eventId = (await pool.query<{ id: number }>("INSERT INTO events (owner_id, name, seats) VALUES ($1, 'Synthetic Fault Fest', 5) RETURNING id", [owner.id])).rows[0]!.id;
  });
  beforeEach(async () => { await clearStorage(); await pool.query("DELETE FROM assets"); await pool.query("UPDATE events SET cover_asset_id = NULL"); });

  test("DB failure AFTER the upload: controlled error, the object is compensated away, FAILED row, the old cover survives", async () => {
    const healthy = new CoverService(events, new PgAssetRepository(pool), store(), MAX);
    const first = await healthy.upload(admin, eventId, body(makePng(9, 9, 100)));
    assert.equal(first.ok, true, JSON.stringify(first));
    const faulty = new CoverService(events, new PgAssetRepository(pool, { beforeAttach: async () => { throw new Error("simulated database failure"); } }), store(), MAX);
    await assert.rejects(faulty.upload(admin, eventId, body(makePng(10, 10, 100))), /simulated database failure/);
    const all = await rows();
    assert.deepEqual(all.map((r) => r.status), ["READY", "FAILED"]);
    assert.equal((await keysUnder()).length, 1, "the failed upload's object was deleted");
    assert.equal((await healthy.cover(eventId) as { ok: boolean }).ok, true, "the previous cover is still served");
  });

  test("DB failure AND failed compensation (the residual crash window): a recoverable state, then reconciliation reclaims it", async () => {
    // A store that cannot delete: models 'the process died / storage was down right after the upload'.
    const real = store();
    const noDelete: ObjectStore = {
      put: (...a) => real.put(...a), get: (...a) => real.get(...a), head: (...a) => real.head(...a), list: (p) => real.list(p),
      delete: async () => { throw new StorageUnavailableError(); },
    };
    const svc = new CoverService(events, new PgAssetRepository(pool, { beforeAttach: async () => { throw new Error("simulated database failure"); } }), noDelete, MAX);
    await assert.rejects(svc.upload(admin, eventId, body(makePng())), /simulated database failure/);
    assert.equal((await keysUnder()).length, 1, "the orphan object is still there: the crash window is real");
    assert.equal((await rows())[0]!.status, "FAILED", "but the row says so (mark-failed worked, only the delete failed)");
    assert.equal((await svc.cover(eventId) as { ok: boolean }).ok, false, "nothing is served");

    const report = await reconcileAssets(pool, real);
    assert.equal(report.reclaimed, 1);
    assert.deepEqual(await keysUnder(), [], "reconciliation deleted the object and then the row");
    assert.equal((await rows()).length, 0);
  });

  test("reconcile: expired PENDING rows are failed and reclaimed; a LIVE pending upload and a READY cover are never touched", async () => {
    const real = store();
    const repo = new PgAssetRepository(pool);
    const svc = new CoverService(events, repo, real, MAX);
    assert.equal((await svc.upload(admin, eventId, body(makePng()))).ok, true); // READY
    const ready = (await rows("status = 'READY'"))[0]!;
    const expired = await repo.createPending(eventId, admin.id, `events/${eventId}/covers/expired.png`, null, 900);
    await real.put(expired.objectKey, Buffer.from("x"), { contentLength: 1, contentType: "image/png" });
    const live = await repo.createPending(eventId, admin.id, `events/${eventId}/covers/live.png`, null, 900);
    await real.put(live.objectKey, Buffer.from("y"), { contentLength: 1, contentType: "image/png" });
    await pool.query("UPDATE assets SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.id]);

    const report = await reconcileAssets(pool, real, { graceMs: 0 });
    assert.equal(report.expired, 1);
    const left = await keysUnder();
    assert.ok(left.includes(ready.object_key), "READY object kept");
    assert.ok(left.includes(live.objectKey), "an in-flight (unexpired PENDING) upload's object kept");
    assert.ok(!left.includes(expired.objectKey), "the abandoned upload's object reclaimed");
    assert.deepEqual((await rows()).map((r) => r.status).sort(), ["PENDING", "READY"]);
  });

  test("reconcile: an object with NO row is an orphan (deleted only once older than the grace period)", async () => {
    const real = store();
    const key = `events/${eventId}/covers/orphan.png`;
    await real.put(key, Buffer.from("orphan"), { contentLength: 6, contentType: "image/png" });
    assert.equal((await reconcileAssets(pool, real, { graceMs: 60_000 })).orphansDeleted, 0, "too young: could be an upload racing its own commit");
    assert.deepEqual(await keysUnder(), [key]);
    assert.equal((await reconcileAssets(pool, real, { graceMs: 0 })).orphansDeleted, 1);
    assert.deepEqual(await keysUnder(), []);
  });

  test("storage UNAVAILABLE: a controlled StorageUnavailableError, the row is FAILED, nothing is READY; the boundary answers 503", async () => {
    const dead = new S3ObjectStore({ ...parseStorageConfig({ S3_ENDPOINT: "http://127.0.0.1:1", S3_ACCESS_KEY: "abcdef", S3_SECRET_KEY: "12345678", S3_BUCKET: "nope-test" })! });
    const svc = new CoverService(events, new PgAssetRepository(pool), dead, MAX);
    const t0 = Date.now();
    await assert.rejects(svc.upload(admin, eventId, body(makePng())), (e) => e instanceof StorageUnavailableError);
    assert.ok(Date.now() - t0 < 10_000, "bounded by the configured timeouts");
    assert.deepEqual((await rows()).map((r) => r.status), ["FAILED"]);

    // the HTTP mapping: StorageUnavailableError -> 503 + Retry-After, generic body (no host, no SDK message)
    const logs: Record<string, unknown>[] = [];
    const boundary = createErrorBoundary((r) => logs.push(r));
    const headers: Record<string, unknown> = {};
    let status = 0, payload = "";
    const res = { headersSent: false, writableEnded: false, writeHead: (s: number, h: Record<string, unknown>) => { status = s; Object.assign(headers, h); }, end: (p: string) => { payload = p; } };
    await boundary({} as never, res as never, { requestId: "r1", route: "x" } as never, async () => { throw new StorageUnavailableError(); });
    assert.equal(status, 503);
    assert.equal(headers["Retry-After"], "5");
    assert.doesNotMatch(payload, /127\.0\.0\.1|S3|bucket/i);
    assert.equal(logs[0]!["kind"], "storage-unavailable");
  });

  test("conditional write: a second createOnly PUT to the same key fails with PreconditionFailed (no overwrite)", async () => {
    const real = store();
    const key = `events/${eventId}/covers/once.png`;
    await real.put(key, Buffer.from("first"), { contentLength: 5, contentType: "image/png", createOnly: true });
    await assert.rejects(real.put(key, Buffer.from("second"), { contentLength: 6, contentType: "image/png", createOnly: true }), (e) => e instanceof PreconditionFailedError);
    const obj = await real.get(key);
    const chunks: Buffer[] = [];
    for await (const c of obj!.body) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), "first");
  });
});
