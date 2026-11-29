import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pool } from "../src/db/pool.ts";
import { PgEventRepository } from "../src/modules/events/repository.ts";
import { EventService } from "../src/modules/events/service.ts";
import { PgAssetRepository } from "../src/modules/assets/repository.ts";
import { UploadService } from "../src/modules/assets/uploads.ts";
import type { UploadSettings } from "../src/modules/assets/uploads.ts";
import { reconcileAssets } from "../src/modules/assets/reconcile.ts";
import { logSink } from "../src/server.ts";
import { useServer, userToken } from "./helpers.ts";
import { clearStorage, keysUnder, makePng, sha256, storageEnabled, store } from "./assets-fixtures.ts";

const api = useServer({ asAdmin: false });
const skip = storageEnabled ? false : "TEST_S3_ENDPOINT is not set (no object storage for tests)";
const MIB = 1024 * 1024;

type J = Record<string, any>;
async function call(method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: J; headers: Headers }> {
  const res = await fetch(`${api.base}/api/v1${path}`, {
    method,
    headers: { "X-Test-Anon": "1", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {}, headers: res.headers };
}
const rows = async (where = "TRUE") => (await pool.query<{ id: number; status: string; object_key: string; staging_key: string | null; upload_id: string | null; kind: string; failure_reason: string | null }>(`SELECT id, status, object_key, staging_key, upload_id, kind, failure_reason FROM assets WHERE ${where} ORDER BY id`)).rows;
const putUrl = (url: string, body: Buffer, headers: Record<string, string> = {}) => fetch(url, { method: "PUT", body: body as never, headers });
// Deterministic synthetic bytes (not a real file): a cheap xorshift stream.
function synthetic(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i += 4) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out.writeUInt32LE(x, Math.min(i, size - 4)); }
  return out;
}
async function setup() {
  const org = await userToken(api.base, "organizer");
  const created = await call("POST", "/events", org.token, { name: "Synthetic Direct Upload Fest", seats: 10 });
  return { org, eventId: created.json["id"] as number };
}
async function coverUpload(token: string, eventId: number, png: Buffer, claim: { sha?: string; size?: number; type?: string } = {}) {
  const r = await call("POST", "/uploads/init", token, { eventId, kind: "cover", filename: "c.png", contentType: claim.type ?? "image/png", size: claim.size ?? png.length, sha256: claim.sha ?? sha256(png) });
  return r;
}
async function servedCover(eventId: number): Promise<Buffer | undefined> {
  const r = await fetch(`${api.base}/api/v1/events/${eventId}/cover`, { headers: { "X-Test-Anon": "1" } });
  return r.status === 200 ? Buffer.from(await r.arrayBuffer()) : undefined;
}
async function directCover(token: string, eventId: number, png: Buffer): Promise<number> {
  const init = await coverUpload(token, eventId, png);
  assert.equal(init.status, 201);
  const d = init.json["data"] as J;
  assert.equal((await putUrl(d["upload"].url, png, d["upload"].headers)).status, 200);
  assert.equal((await call("POST", `/uploads/${d["id"]}/complete`, token)).status, 200);
  return d["id"] as number;
}
// Multipart helpers
async function labInit(token: string, eventId: number, file: Buffer) {
  return call("POST", "/uploads/init", token, { eventId, kind: "lab", contentType: "application/octet-stream", size: file.length, sha256: sha256(file) });
}
async function uploadParts(token: string, id: number, file: Buffer, partSize: number, numbers: number[], bytesFor = (n: number) => file.subarray((n - 1) * partSize, Math.min(file.length, n * partSize))) {
  const signed = await call("POST", `/uploads/${id}/parts`, token, { partNumbers: numbers, sha256: sha256(file), size: file.length });
  assert.equal(signed.status, 200, JSON.stringify(signed.json));
  const out: { partNumber: number; etag: string }[] = [];
  for (const p of signed.json["data"].parts as J[]) {
    const res = await putUrl(p["url"], bytesFor(p["partNumber"]));
    assert.equal(res.status, 200, `part ${p["partNumber"]}`);
    out.push({ partNumber: p["partNumber"], etag: res.headers.get("etag")! });
  }
  return out;
}

describe("lecture 25: single signed upload (cover) with verified finalize", { skip }, () => {
  before(clearStorage);
  beforeEach(async () => { await clearStorage(); await pool.query("DELETE FROM assets"); });
  after(clearStorage);

  test("owner uploads straight to storage with a scoped signed URL; finalize verifies and attaches; bytes round-trip; nothing secret is stored or returned", async () => {
    const { org, eventId } = await setup();
    const png = makePng(40, 30, 3000);
    const init = await coverUpload(org.token, eventId, png);
    assert.equal(init.status, 201);
    const d = init.json["data"] as J;
    assert.equal(d["status"], "PENDING");
    assert.match(d["upload"].url, /X-Amz-Signature=/);
    assert.match(d["upload"].url, /\/staging\//, "the signed key is a STAGING key, never the final key");
    assert.doesNotMatch(JSON.stringify(init.json), new RegExp(process.env["S3_SECRET_KEY"]!), "the secret key never reaches the client");
    const stored = JSON.stringify((await pool.query("SELECT * FROM assets")).rows);
    assert.doesNotMatch(stored, /X-Amz|https?:\/\/|secret/i, "no signed URL is persisted");

    assert.equal((await putUrl(d["upload"].url, png, d["upload"].headers)).status, 200);
    assert.equal((await servedCover(eventId)), undefined, "still no cover: uploaded is not READY");
    const done = await call("POST", `/uploads/${d["id"]}/complete`, org.token);
    assert.equal(done.status, 200);
    assert.equal(done.json["data"].status, "READY");
    assert.equal(done.json["data"].sha256, sha256(png));
    assert.deepEqual(await servedCover(eventId), png, "the public cover is exactly the uploaded bytes");

    const keys = await keysUnder("");
    assert.equal(keys.filter((k) => k.startsWith("staging/")).length, 0, "the staging copy was removed after promotion");
    assert.equal(keys.filter((k) => k.startsWith("events/")).length, 1);

    const dl = await call("GET", `/assets/${d["id"]}/download`, org.token);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("cache-control"), "no-store", "a response carrying a signed URL is never cacheable");
    const got = Buffer.from(await (await fetch(dl.json["data"].url)).arrayBuffer());
    assert.equal(sha256(got), sha256(png), "private signed GET returns the same bytes");
  });

  test("authorization: unauthenticated 401 everywhere; attendee/wrong-owner cannot init; another owner cannot inspect, sign, finalize, abort or download", async () => {
    const { org, eventId } = await setup();
    const other = await userToken(api.base, "organizer");
    const attendee = await userToken(api.base, "attendee");
    const png = makePng();
    for (const [m, p, b] of [["POST", "/uploads/init", {}], ["GET", "/uploads/1", undefined], ["POST", "/uploads/1/parts", {}], ["POST", "/uploads/1/complete", {}], ["DELETE", "/uploads/1", undefined], ["GET", "/assets/1/download", undefined]] as const) {
      assert.equal((await call(m, p, null, b)).status, 401, `${m} ${p}`);
    }
    assert.equal((await coverUpload(attendee.token, eventId, png)).status, 403);
    assert.equal((await coverUpload(other.token, eventId, png)).status, 403);
    assert.equal((await coverUpload(org.token, 99999, png)).status, 404);
    assert.equal((await rows()).length, 0, "rejected inits created nothing");

    const id = await directCover(org.token, eventId, png);
    const pending = (await coverUpload(org.token, eventId, makePng(9, 9, 10))).json["data"].id as number;
    for (const [m, p, b] of [["GET", `/uploads/${pending}`, undefined], ["POST", `/uploads/${pending}/parts`, { partNumbers: [1], sha256: "0".repeat(64), size: 1 }], ["POST", `/uploads/${pending}/complete`, {}], ["DELETE", `/uploads/${pending}`, undefined], ["GET", `/assets/${id}/download`, undefined]] as const) {
      const r = await call(m, p, other.token, b);
      // A cover of a public event may be READ (download) by any authenticated user; every other action is owner/admin only.
      assert.equal(r.status, p.startsWith("/assets") ? 200 : 404, `${m} ${p} as another user`);
    }
    assert.equal((await rows(`id = ${pending}`))[0]!.status, "PENDING", "the other user's abort/complete had no effect");
  });

  test("init validation: unknown keys, bad digest, zero/oversize size, wrong type, kind lab with an image type", async () => {
    const { org, eventId } = await setup();
    const ok = { eventId, kind: "cover", contentType: "image/png", size: 100, sha256: "a".repeat(64) };
    for (const [label, patch] of [["unknown key", { price: 1 }], ["bad sha", { sha256: "XYZ" }], ["size 0", { size: 0 }], ["size huge", { size: 6 * MIB }], ["text type", { contentType: "text/plain" }], ["lab+image", { kind: "lab" }], ["kind", { kind: "video" }], ["event id", { eventId: "1" }]] as const) {
      const r = await call("POST", "/uploads/init", org.token, { ...ok, ...patch });
      assert.equal(r.status, 422, label);
    }
    assert.equal((await call("POST", "/uploads/init", org.token, [])).status, 422);
    assert.equal((await rows()).length, 0);
  });

  test("the client's claim is checked against the REAL bytes: wrong digest, text renamed to png, nothing uploaded, wrong length at the storage door", async () => {
    const { org, eventId } = await setup();
    const good = makePng(12, 12, 400);
    await directCover(org.token, eventId, good);
    // (a) digest of A claimed, bytes of B (same length) uploaded
    const a = makePng(20, 20, 600), b = Buffer.from(a);
    b[b.length - 20] = b[b.length - 20]! ^ 0xff;
    let init = (await coverUpload(org.token, eventId, a)).json["data"] as J;
    assert.equal((await putUrl(init["upload"].url, b, init["upload"].headers)).status, 200);
    let done = await call("POST", `/uploads/${init["id"]}/complete`, org.token);
    assert.deepEqual([done.status, done.json["code"]], [422, "checksum-mismatch"]);
    // (b) text with a matching digest but not an image
    const text = Buffer.from("<html><script>alert(1)</script></html>");
    init = (await coverUpload(org.token, eventId, text)).json["data"] as J;
    await putUrl(init["upload"].url, text, init["upload"].headers);
    done = await call("POST", `/uploads/${init["id"]}/complete`, org.token);
    assert.deepEqual([done.status, done.json["code"]], [422, "unsupported-type"]);
    // (c) nothing uploaded at all
    init = (await coverUpload(org.token, eventId, makePng(7, 7, 5))).json["data"] as J;
    done = await call("POST", `/uploads/${init["id"]}/complete`, org.token);
    assert.deepEqual([done.status, done.json["code"]], [422, "no-upload"]);
    // (d) the signature pins the length: sending a different amount is refused by storage itself
    const png = makePng(30, 30, 900);
    init = (await coverUpload(org.token, eventId, png)).json["data"] as J;
    assert.notEqual((await putUrl(init["upload"].url, Buffer.concat([png, Buffer.from("x")]), init["upload"].headers)).status, 200);
    assert.notEqual((await putUrl(init["upload"].url, png, { "Content-Type": "text/plain" })).status, 200, "and the signed content type");
    // every failure: FAILED rows, no leftovers, the old cover untouched
    assert.deepEqual((await rows("status = 'FAILED'")).map((r) => r.failure_reason).sort(), ["checksum-mismatch", "no-upload", "unsupported-type"]);
    assert.deepEqual(await servedCover(eventId), good);
    assert.equal((await keysUnder("events/")).length, 1);
  });

  test("replay: a still-valid signed PUT cannot change verified bytes; repeated complete is idempotent; swapping staging before finalize is caught", async () => {
    const { org, eventId } = await setup();
    const png = makePng(24, 24, 800);
    const init = (await coverUpload(org.token, eventId, png)).json["data"] as J;
    await putUrl(init["upload"].url, png, init["upload"].headers);
    const first = await call("POST", `/uploads/${init["id"]}/complete`, org.token);
    assert.equal(first.status, 200);
    // the URL is still valid (bearer capability until expiry): replay it with different, same-length bytes
    const evil = Buffer.from(png);
    evil[evil.length - 30] = evil[evil.length - 30]! ^ 0xff;
    const replay = await putUrl(init["upload"].url, evil, init["upload"].headers);
    assert.equal(replay.status, 200, "storage accepts the write: the URL really is replayable");
    assert.deepEqual(await servedCover(eventId), png, "but it landed on the staging key; the verified final object is untouched");
    const again = await call("POST", `/uploads/${init["id"]}/complete`, org.token);
    assert.equal(again.status, 200);
    assert.equal(again.json["data"].id, first.json["data"].id, "same asset: no duplicate attachment");
    assert.equal((await rows("status = 'READY'")).length, 1);
    assert.deepEqual(await servedCover(eventId), png);
    // swap between upload and finalize (the TOCTOU window): finalize verifies the FINAL copy, so the swap is detected
    const png2 = makePng(26, 26, 900), swapped = Buffer.from(png2);
    swapped[swapped.length - 30] = swapped[swapped.length - 30]! ^ 0xff;
    const i2 = (await coverUpload(org.token, eventId, png2)).json["data"] as J;
    await putUrl(i2["upload"].url, png2, i2["upload"].headers);
    await putUrl(i2["upload"].url, swapped, i2["upload"].headers);
    const bad = await call("POST", `/uploads/${i2["id"]}/complete`, org.token);
    assert.deepEqual([bad.status, bad.json["code"]], [422, "checksum-mismatch"]);
    assert.deepEqual(await servedCover(eventId), png, "the previous cover survives a failed replacement");
  });

  test("expiry and scope: a 1-second URL is refused after expiry; a different key or method is refused; a new signature works", async () => {
    const { org, eventId } = await setup();
    const events = new EventService(new PgEventRepository(pool));
    const svc = new UploadService(events, new PgAssetRepository(pool), store(), settings({ uploadUrlTtlSeconds: 1 }));
    const png = makePng(15, 15, 100);
    const r = await svc.init({ id: org.id, role: "organizer" }, { eventId, kind: "cover", contentType: "image/png", size: png.length, sha256: sha256(png) });
    assert.equal(r.ok, true);
    const up = (r as any).value.upload as J;
    const wrongKey = up["url"].replace("/staging/", "/staging/x");
    assert.equal((await putUrl(wrongKey, png, up["headers"])).status, 403, "signature is bound to the key");
    assert.equal((await fetch(up["url"], { method: "GET" })).status, 403, "and to the method");
    await new Promise((res) => setTimeout(res, 2500));
    assert.equal((await putUrl(up["url"], png, up["headers"])).status, 403, "expired");
    // renewal = a new signature for the same object (single uploads re-sign by presigning again at the store)
    const fresh = await store().presignPut((await rows())[0]!.staging_key!, { ttlSeconds: 30, contentType: "image/png", contentLength: png.length });
    assert.equal((await putUrl(fresh, png, up["headers"])).status, 200);
  });

  test("abort: PENDING -> ABORTED (idempotent), finalize afterwards is refused, a READY asset cannot be aborted, reconciliation reclaims", async () => {
    const { org, eventId } = await setup();
    const png = makePng(18, 18, 100);
    const init = (await coverUpload(org.token, eventId, png)).json["data"] as J;
    await putUrl(init["upload"].url, png, init["upload"].headers);
    assert.equal((await call("DELETE", `/uploads/${init["id"]}`, org.token)).status, 204);
    assert.equal((await call("DELETE", `/uploads/${init["id"]}`, org.token)).status, 204, "idempotent");
    assert.equal((await call("GET", `/uploads/${init["id"]}`, org.token)).json["data"].status, "ABORTED");
    assert.deepEqual([(await call("POST", `/uploads/${init["id"]}/complete`, org.token)).status], [409]);
    assert.equal(await servedCover(eventId), undefined);
    const readyId = await directCover(org.token, eventId, makePng(19, 19, 100));
    assert.equal((await call("DELETE", `/uploads/${readyId}`, org.token)).status, 409);
    const report = await reconcileAssets(pool, store(), { graceMs: 0 });
    assert.ok(report.reclaimed >= 1);
    assert.deepEqual((await rows()).map((r) => r.status), ["READY"]);
    assert.equal((await keysUnder("staging/")).length, 0);
  });

  test("abort racing finalize: exactly one wins and the end state is consistent (READY with its object, or ABORTED with none)", async () => {
    const { org, eventId } = await setup();
    let ready = 0, aborted = 0;
    for (let i = 0; i < 12; i++) {
      const png = makePng(10 + i, 10 + i, 300 + i);
      const init = (await coverUpload(org.token, eventId, png)).json["data"] as J;
      await putUrl(init["upload"].url, png, init["upload"].headers);
      const [c, a] = await Promise.all([call("POST", `/uploads/${init["id"]}/complete`, org.token), call("DELETE", `/uploads/${init["id"]}`, org.token)]);
      const row = (await rows(`id = ${init["id"]}`))[0]!;
      if (c.status === 200) { assert.equal(a.status, 409); assert.ok(["READY", "REPLACED"].includes(row.status) || row === undefined); ready++; }
      else { assert.deepEqual([c.status, a.status], [409, 204]); assert.equal(row.status, "ABORTED"); assert.equal(await store().head(row.object_key), undefined); aborted++; }
    }
    assert.equal(ready + aborted, 12);
    assert.ok((await rows("status = 'READY'")).length <= 1, "at most one active cover");
  });

  test("concurrent finalize of the same upload: one attachment, no duplicates", async () => {
    const { org, eventId } = await setup();
    const png = makePng(33, 33, 2000);
    const init = (await coverUpload(org.token, eventId, png)).json["data"] as J;
    await putUrl(init["upload"].url, png, init["upload"].headers);
    const rs = await Promise.all(Array.from({ length: 6 }, () => call("POST", `/uploads/${init["id"]}/complete`, org.token)));
    assert.ok(rs.every((r) => r.status === 200 || r.status === 409), rs.map((r) => r.status).join());
    assert.ok(rs.some((r) => r.status === 200));
    assert.equal((await rows("status = 'READY'")).length, 1);
    assert.deepEqual(await servedCover(eventId), png);
    assert.equal((await call("POST", `/uploads/${init["id"]}/complete`, org.token)).status, 200, "a later repeat returns the same READY asset");
  });

  test("storage completed but the database step failed: the retry verifies the expected object and finishes, once; the old cover survives meanwhile", async () => {
    const { org, eventId } = await setup();
    const old = makePng(8, 8, 50);
    await directCover(org.token, eventId, old);
    const events = new EventService(new PgEventRepository(pool));
    let n = 0;
    const flaky = new PgAssetRepository(pool, { beforeAttach: async () => { if (n++ === 0) throw new Error("simulated database failure"); } });
    const svc = new UploadService(events, flaky, store(), settings({ leaseSeconds: 0 }));
    const actor = { id: org.id, role: "organizer" as const };
    const png = makePng(28, 28, 700);
    const init = await svc.init(actor, { eventId, kind: "cover", contentType: "image/png", size: png.length, sha256: sha256(png) });
    const d = (init as any).value as J;
    await putUrl(d["upload"].url, png, d["upload"].headers);
    await assert.rejects(svc.complete(actor, d["id"], {}), /simulated database failure/);
    assert.equal((await rows(`id = ${d["id"]}`))[0]!.status, "VERIFYING", "not failed: the verified object is exactly what the retry re-checks");
    assert.deepEqual(await servedCover(eventId), old, "the previous cover is still served");
    const retry = await svc.complete(actor, d["id"], {});
    assert.equal(retry.ok, true);
    assert.deepEqual(await servedCover(eventId), png);
    assert.equal((await rows("status = 'READY'")).length, 1);
    assert.equal((await keysUnder("events/")).length, 1);
  });

  test("per-user quota: at most UPLOAD_MAX_ACTIVE unfinished uploads; aborting one frees a slot", async () => {
    const { org, eventId } = await setup();
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await coverUpload(org.token, eventId, makePng(10 + i, 10, 10));
      assert.equal(r.status, 201);
      ids.push(r.json["data"].id);
    }
    const sixth = await coverUpload(org.token, eventId, makePng(30, 10, 10));
    assert.deepEqual([sixth.status, sixth.json["code"]], [429, "UPLOAD_QUOTA"]);
    assert.equal((await call("DELETE", `/uploads/${ids[0]}`, org.token)).status, 204);
    assert.equal((await coverUpload(org.token, eventId, makePng(31, 10, 10))).status, 201);
  });

  test("logs never contain signed URLs, signatures or the secret key", async () => {
    const { org, eventId } = await setup();
    const lines: string[] = [];
    const before = logSink.write;
    logSink.write = (l) => lines.push(l);
    try {
      const png = makePng(21, 21, 100);
      const d = (await coverUpload(org.token, eventId, png)).json["data"] as J;
      await putUrl(d["upload"].url, png, d["upload"].headers);
      await call("POST", `/uploads/${d["id"]}/complete`, org.token);
      await call("GET", `/assets/${d["id"]}/download`, org.token);
    } finally {
      logSink.write = before;
    }
    assert.ok(lines.length > 0, "something was logged");
    assert.doesNotMatch(lines.join("\n"), new RegExp(`X-Amz|Signature|${process.env["S3_SECRET_KEY"]}`));
  });
});

const settings = (patch: Partial<UploadSettings> = {}): UploadSettings => ({ coverMaxBytes: 5 * MIB, labMaxBytes: 256 * MIB, uploadUrlTtlSeconds: 300, downloadUrlTtlSeconds: 60, intentTtlSeconds: 3600, maxActive: 5, leaseSeconds: 30, ...patch });

describe("lecture 25: multipart upload (synthetic 20 MiB lab object): parts, resume, integrity, ranges, abort, reconciliation", { skip }, () => {
  const FILE = synthetic(20 * MIB, 7);
  before(clearStorage);
  beforeEach(async () => { await clearStorage(); await pool.query("DELETE FROM assets"); });
  after(clearStorage);

  test("direct multipart with bounded concurrency; completes with verified integrity; private signed GET, 206 range, 416 range, byte-level checks", async () => {
    const { org, eventId } = await setup();
    const init = await labInit(org.token, eventId, FILE);
    assert.equal(init.status, 201);
    const d = init.json["data"] as J;
    assert.deepEqual([d["mode"], d["partSize"], d["partCount"]], ["multipart", 8 * MIB, 3]);
    assert.equal(d["upload"], undefined, "no URL is handed out at init; parts are signed on request");
    // bounded concurrency 2 (a tiny pool, not Promise.all over everything)
    const todo = [1, 2, 3];
    const done: { partNumber: number; etag: string }[] = [];
    let active = 0, peak = 0;
    await Promise.all(Array.from({ length: 2 }, async () => {
      for (let n = todo.shift(); n !== undefined; n = todo.shift()) {
        active++; peak = Math.max(peak, active);
        done.push(...(await uploadParts(org.token, d["id"], FILE, 8 * MIB, [n])));
        active--;
      }
    }));
    assert.equal(peak, 2);
    const st = (await call("GET", `/uploads/${d["id"]}`, org.token)).json["data"] as J;
    assert.deepEqual([st["uploadedParts"].length, st["missingParts"]], [3, []]);
    const fin = await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts: done });
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    assert.equal(fin.json["data"].status, "READY");
    assert.equal(fin.json["data"].sha256, sha256(FILE));

    const dl = (await call("GET", `/assets/${d["id"]}/download`, org.token)).json["data"] as J;
    const whole = Buffer.from(await (await fetch(dl["url"])).arrayBuffer());
    assert.equal(sha256(whole), sha256(FILE), "the whole object round-trips byte for byte");
    const part = await fetch(dl["url"], { headers: { Range: "bytes=1000-1999" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 1000-1999/${FILE.length}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), FILE.subarray(1000, 2000));
    const tail = await fetch(dl["url"], { headers: { Range: `bytes=${FILE.length - 10}-` } });
    assert.deepEqual([tail.status, Buffer.from(await tail.arrayBuffer()).equals(FILE.subarray(FILE.length - 10))], [206, true]);
    const unsat = await fetch(dl["url"], { headers: { Range: `bytes=${FILE.length + 5}-` } });
    assert.equal(unsat.status, 416);
    assert.ok(["bytes */" + FILE.length, null].includes(unsat.headers.get("content-range")), "416 (this provider omits Content-Range; the RFC suggests bytes */N)");

    assert.equal((await keysUnder("events/")).length, 1);
    assert.equal(await servedCover(eventId), undefined, "a lab object is not a cover");
  });

  test("interrupt and resume: confirmed parts are kept, only the missing part is sent, the final bytes verify", async () => {
    const { org, eventId } = await setup();
    const d = (await labInit(org.token, eventId, FILE)).json["data"] as J;
    const first = await uploadParts(org.token, d["id"], FILE, 8 * MIB, [1, 3]); // the client "dies" here
    const st = (await call("GET", `/uploads/${d["id"]}`, org.token)).json["data"] as J;
    assert.deepEqual(st["missingParts"], [2], "storage, not the client's memory, says what is missing");
    assert.deepEqual(st["uploadedParts"].map((p: J) => p["partNumber"]), [1, 3]);
    const known = new Map(st["uploadedParts"].map((p: J) => [p["partNumber"], p["etag"]]));
    assert.equal(known.get(1), first[0]!.etag, "the ETag reported by the server equals what the client was given");
    const second = await uploadParts(org.token, d["id"], FILE, 8 * MIB, [2]);
    const all = [...st["uploadedParts"].map((p: J) => ({ partNumber: p["partNumber"], etag: p["etag"] })), ...second];
    const fin = await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts: all });
    assert.equal(fin.status, 200);
    const dl = (await call("GET", `/assets/${d["id"]}/download`, org.token)).json["data"] as J;
    assert.equal(sha256(Buffer.from(await (await fetch(dl["url"])).arrayBuffer())), sha256(FILE));
  });

  test("negative cases: bad part plan, different file on resume, missing part, wrong ETag (fixable), wrong-length part", async () => {
    const { org, eventId } = await setup();
    const d = (await labInit(org.token, eventId, FILE)).json["data"] as J;
    const sign = (body: unknown) => call("POST", `/uploads/${d["id"]}/parts`, org.token, body);
    const ident = { sha256: sha256(FILE), size: FILE.length };
    for (const partNumbers of [[0], [4], [], [1.5], Array.from({ length: 21 }, (_, i) => i + 1) , "1"]) assert.equal((await sign({ partNumbers, ...ident })).status, 422, JSON.stringify(partNumbers));
    assert.equal((await sign({ partNumbers: [1], ...ident, extra: 1 })).status, 422);
    const other = synthetic(20 * MIB, 99);
    const mismatch = await sign({ partNumbers: [1], sha256: sha256(other), size: other.length });
    assert.deepEqual([mismatch.status, mismatch.json["code"]], [409, "FILE_MISMATCH"], "a different file cannot be spliced into this upload");
    assert.deepEqual([(await sign({ partNumbers: [1], sha256: ident.sha256, size: FILE.length - 1 })).status], [409]);

    const etags = await uploadParts(org.token, d["id"], FILE, 8 * MIB, [1, 2]);
    // missing part 3
    assert.equal((await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts: etags })).status, 422);
    // part 3 never uploaded but listed
    const claimed3 = [...etags, { partNumber: 3, etag: '"deadbeef"' }];
    assert.deepEqual([(await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts: claimed3 })).json["code"]], ["missing-part"]);
    // a wrong-length part is refused by the signature itself
    const p3 = (await sign({ partNumbers: [3], ...ident })).json["data"].parts[0] as J;
    assert.notEqual((await putUrl(p3["url"], FILE.subarray(16 * MIB, 16 * MIB + 100))).status, 200, "signed Content-Length (4 MiB) is enforced");
    const e3 = (await putUrl(p3["url"], FILE.subarray(16 * MIB))).headers.get("etag")!;
    // wrong ETag for part 2: rejected, upload NOT burned
    const wrong = await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts: [etags[0], { partNumber: 2, etag: '"00000000000000000000000000000000"' }, { partNumber: 3, etag: e3 }] });
    assert.deepEqual([wrong.status, wrong.json["code"]], [422, "etag-mismatch"]);
    assert.equal((await rows(`id = ${d["id"]}`))[0]!.status, "PENDING");
    const fin = await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts: [...etags, { partNumber: 3, etag: e3 }] });
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
  });

  test("a corrupted part (right length, wrong bytes) is caught by the end-to-end checksum: FAILED, object and upload cleaned up", async () => {
    const { org, eventId } = await setup();
    const d = (await labInit(org.token, eventId, FILE)).json["data"] as J;
    const parts = await uploadParts(org.token, d["id"], FILE, 8 * MIB, [1, 2, 3], (n) => (n === 2 ? synthetic(8 * MIB, 1234) : FILE.subarray((n - 1) * 8 * MIB, Math.min(FILE.length, n * 8 * MIB))));
    const fin = await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts });
    assert.deepEqual([fin.status, fin.json["code"]], [422, "checksum-mismatch"]);
    const row = (await rows())[0]!;
    assert.equal(row.status, "FAILED");
    assert.equal(await store().head(row.object_key), undefined);
    assert.deepEqual(await keysUnder("events/"), []);
  });

  test("abort removes the abandoned parts; later part uploads fail; ABORTED rows are reclaimed", async () => {
    const { org, eventId } = await setup();
    const d = (await labInit(org.token, eventId, FILE)).json["data"] as J;
    await uploadParts(org.token, d["id"], FILE, 8 * MIB, [1]);
    const open = async () => { const o: string[] = []; for await (const u of store().listOpenUploads("events/")) o.push(u.uploadId); return o; };
    assert.equal((await open()).length, 1, "the parts are held (and billed) by an open multipart upload");
    const signedBefore = (await call("POST", `/uploads/${d["id"]}/parts`, org.token, { partNumbers: [2], sha256: sha256(FILE), size: FILE.length })).json["data"].parts[0] as J;
    assert.equal((await call("DELETE", `/uploads/${d["id"]}`, org.token)).status, 204);
    assert.equal((await open()).length, 0, "abort released them");
    assert.notEqual((await putUrl(signedBefore["url"], FILE.subarray(8 * MIB, 16 * MIB))).status, 200, "a part URL signed earlier is useless after abort");
    assert.equal((await call("POST", `/uploads/${d["id"]}/parts`, org.token, { partNumbers: [2], sha256: sha256(FILE), size: FILE.length })).status, 409);
    await reconcileAssets(pool, store(), { graceMs: 0 });
    assert.equal((await rows()).length, 0);
  });

  test("storage completed the multipart upload but the API step failed: retry verifies the existing object (no re-upload, no NoSuchUpload failure)", async () => {
    const { org, eventId } = await setup();
    const events = new EventService(new PgEventRepository(pool));
    let n = 0;
    const svc = new UploadService(events, new PgAssetRepository(pool), store(), settings({ leaseSeconds: 0 }), { afterStorageComplete: async () => { if (n++ === 0) throw new Error("simulated crash after CompleteMultipartUpload"); } });
    const actor = { id: org.id, role: "organizer" as const };
    const init = await svc.init(actor, { eventId, kind: "lab", contentType: "application/octet-stream", size: FILE.length, sha256: sha256(FILE) });
    const d = (init as any).value as J;
    const parts = await uploadParts(org.token, d["id"], FILE, 8 * MIB, [1, 2, 3]);
    await assert.rejects(svc.complete(actor, d["id"], { parts }), /simulated crash/);
    const row = (await rows())[0]!;
    assert.equal(row.status, "VERIFYING");
    assert.ok(await store().head(row.object_key), "the object exists although the API never learned it");
    // The retry can no longer call CompleteMultipartUpload (the upload id is consumed): it must find the object instead.
    const retry = await svc.complete(actor, d["id"], { parts });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal((await rows("status = 'READY'")).length, 1);
  });

  test("private download: owner and admin only for lab objects (others get 404); never for a non-READY asset", async () => {
    const { org, eventId } = await setup();
    const other = await userToken(api.base, "organizer");
    const d = (await labInit(org.token, eventId, FILE)).json["data"] as J;
    assert.equal((await call("GET", `/assets/${d["id"]}/download`, org.token)).status, 404, "PENDING is not downloadable");
    const parts = await uploadParts(org.token, d["id"], FILE, 8 * MIB, [1, 2, 3]);
    await call("POST", `/uploads/${d["id"]}/complete`, org.token, { parts });
    assert.equal((await call("GET", `/assets/${d["id"]}/download`, org.token)).status, 200);
    assert.equal((await call("GET", `/assets/${d["id"]}/download`, api.adminToken)).status, 200);
    assert.equal((await call("GET", `/assets/${d["id"]}/download`, other.token)).status, 404);
    assert.equal((await call("GET", `/assets/${d["id"]}/download`, null)).status, 401);
  });

  test("reconciliation: expired multipart uploads are aborted and reclaimed; stragglers with no live row are aborted; a LIVE upload and READY objects are untouched", async () => {
    const { org, eventId } = await setup();
    const small = synthetic(9 * MIB, 5);
    const live = (await labInit(org.token, eventId, small)).json["data"] as J;
    await uploadParts(org.token, live["id"], small, 8 * MIB, [1]);
    const dead = (await labInit(org.token, eventId, small)).json["data"] as J;
    await uploadParts(org.token, dead["id"], small, 8 * MIB, [1]);
    await pool.query("UPDATE assets SET expires_at = now() - interval '1 minute' WHERE id = $1", [dead["id"]]);
    const stray = await store().createMultipart(`events/${eventId}/labs/straggler.bin`, "application/octet-stream"); // an open upload no row knows about
    const readyId = await directCover(org.token, eventId, makePng(14, 14, 200));
    const report = await reconcileAssets(pool, store(), { graceMs: 0 });
    assert.equal(report.expired, 1);
    assert.ok(report.uploadsAborted >= 1, "the straggler was aborted");
    const open: { key: string; uploadId: string }[] = [];
    for await (const u of store().listOpenUploads("events/")) open.push(u);
    assert.deepEqual(open.map((u) => u.uploadId), [(await rows(`id = ${live["id"]}`))[0]!.upload_id], "only the live upload is still open");
    assert.ok(!open.some((u) => u.uploadId === stray));
    assert.deepEqual((await rows()).map((r) => [r.id, r.status]).sort(), [[live["id"], "PENDING"], [readyId, "READY"]].sort());
    assert.equal((await keysUnder("events/")).filter((k) => k.includes("/covers/")).length, 1, "the READY cover's object survived");
  });
});
