import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inspectingStream, sniffImage, UploadRejected } from "../src/modules/assets/image.ts";
import { makeJpeg, makePng, makeWebp, sha256 } from "./assets-fixtures.ts";

const sniff = (b: Buffer) => sniffImage(b.subarray(0, 128 * 1024), b.subarray(Math.max(0, b.length - 16)), b.length);

test("sniff: valid PNG, JPEG and WebP report their real type and size", () => {
  assert.deepEqual(sniff(makePng(30, 20)), { ok: true, type: "image/png", width: 30, height: 20 });
  assert.deepEqual(sniff(makeJpeg(40, 25)), { ok: true, type: "image/jpeg", width: 40, height: 25 });
  assert.deepEqual(sniff(makeWebp(12, 9)), { ok: true, type: "image/webp", width: 12, height: 9 });
});

test("sniff: empty, text, truncated, wrong-signature and oversized-dimension inputs are rejected with a reason", () => {
  assert.deepEqual(sniff(Buffer.alloc(0)), { ok: false, reason: "empty" });
  assert.deepEqual(sniff(Buffer.from("GIF89a....")), { ok: false, reason: "unsupported-type" });
  assert.deepEqual(sniff(Buffer.from("<html><script>alert(1)</script></html>")), { ok: false, reason: "unsupported-type" });
  const png = makePng();
  assert.deepEqual(sniff(png.subarray(0, png.length - 5)), { ok: false, reason: "truncated" }); // no IEND
  const jpeg = makeJpeg();
  assert.deepEqual(sniff(jpeg.subarray(0, jpeg.length - 1)), { ok: false, reason: "truncated" }); // no EOI
  const webp = makeWebp();
  assert.deepEqual(sniff(webp.subarray(0, webp.length - 3)), { ok: false, reason: "truncated" }); // RIFF size lies
  assert.deepEqual(sniff(makePng(9000, 10)), { ok: false, reason: "too-large-dimensions" });
  assert.deepEqual(sniff(makePng(0, 10)), { ok: false, reason: "malformed" });
  const badIhdr = Buffer.from(png);
  badIhdr.write("XXXX", 12, "latin1");
  assert.deepEqual(sniff(badIhdr), { ok: false, reason: "malformed" });
  // A text file that merely STARTS like a PNG signature is not a PNG.
  assert.equal(sniff(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("hello")])).ok, false);
});

test("inspectingStream: counts, hashes and forwards unchanged; enforces the byte limit by destroying the stream", async () => {
  const png = makePng(16, 16, 50_000);
  const { stream, result } = inspectingStream(1_000_000);
  const got: Buffer[] = [];
  // 1 KiB slices: the digest and the tail window must be correct across chunk boundaries.
  const slices = Array.from({ length: Math.ceil(png.length / 1024) }, (_, i) => png.subarray(i * 1024, (i + 1) * 1024));
  await pipeline(Readable.from(slices), stream, async (src) => { for await (const c of src) got.push(c as Buffer); });
  const r = result();
  assert.equal(Buffer.concat(got).equals(png), true);
  assert.equal(r.bytes, png.length);
  assert.equal(r.sha256, sha256(png));
  assert.equal(r.sniffed.ok, true);

  const small = inspectingStream(100);
  await assert.rejects(
    pipeline(Readable.from([Buffer.alloc(60), Buffer.alloc(60)]), small.stream, async (src) => { for await (const _ of src) { /* drain */ } }),
    (e) => e instanceof UploadRejected && e.code === "too-large",
  );
});
