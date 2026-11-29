// Lectures 24-25: what does THIS local S3-compatible service really do? The design (conditional writes,
// lifecycle cleanup, presigned URLs, ranges) rests on provider behaviour, so it is checked, not assumed.
// Run: npm run experiment:s3-probe     (needs `npm run db:up`-style compose + S3_* in backend/.env)
import {
  AbortMultipartUploadCommand, CopyObjectCommand, CreateBucketCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand, GetObjectCommand, HeadObjectCommand, ListMultipartUploadsCommand, ListPartsCommand,
  PutBucketLifecycleConfigurationCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const env = process.env;
const client = new S3Client({
  endpoint: env["S3_ENDPOINT"]!, region: "us-east-1", forcePathStyle: true,
  credentials: { accessKeyId: env["S3_ACCESS_KEY"]!, secretAccessKey: env["S3_SECRET_KEY"]! },
  requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
});
const Bucket = "probe-bucket";
const results: string[] = [];
const note = (name: string, outcome: string) => { results.push(`${name.padEnd(46)} ${outcome}`); console.log(results.at(-1)); };
const status = (e: unknown) => { const x = e as { $metadata?: { httpStatusCode?: number }; name?: string }; return `${x.$metadata?.httpStatusCode ?? "?"} ${x.name ?? ""}`; };
async function attempt(name: string, fn: () => Promise<string | void>) {
  try { note(name, `OK ${(await fn()) ?? ""}`); } catch (e) { note(name, `ERR ${status(e)}`); }
}

await client.send(new CreateBucketCommand({ Bucket })).catch(() => undefined);
const key = `probe/${Date.now()}.bin`;
await attempt("PUT object", async () => { await client.send(new PutObjectCommand({ Bucket, Key: key, Body: Buffer.from("one") })); });
await attempt("PUT If-None-Match:* on existing (want 412)", async () => { await client.send(new PutObjectCommand({ Bucket, Key: key, Body: Buffer.from("two"), IfNoneMatch: "*" })); return "UNEXPECTED success"; });
await attempt("PUT If-None-Match:* on new key", async () => { await client.send(new PutObjectCommand({ Bucket, Key: `${key}.new`, Body: Buffer.from("x"), IfNoneMatch: "*" })); });
await attempt("PUT If-Match stale etag (want 412)", async () => { await client.send(new PutObjectCommand({ Bucket, Key: key, Body: Buffer.from("three"), IfMatch: '"deadbeef"' })); return "UNEXPECTED success"; });
await attempt("CopyObject If-None-Match:* to new key", async () => { await client.send(new CopyObjectCommand({ Bucket, Key: `${key}.copy`, CopySource: `${Bucket}/${key}`, IfNoneMatch: "*" })); });
await attempt("CopyObject If-None-Match:* existing (want 412)", async () => { await client.send(new CopyObjectCommand({ Bucket, Key: `${key}.copy`, CopySource: `${Bucket}/${key}`, IfNoneMatch: "*" })); return "UNEXPECTED success"; });

const big = Buffer.alloc(100, 7);
await client.send(new PutObjectCommand({ Bucket, Key: `${key}.range`, Body: big }));
const getSigned = await getSignedUrl(client, new GetObjectCommand({ Bucket, Key: `${key}.range` }), { expiresIn: 60 });
await attempt("presigned GET", async () => `${(await fetch(getSigned)).status}`);
await attempt("presigned GET Range 10-19 (want 206)", async () => { const r = await fetch(getSigned, { headers: { Range: "bytes=10-19" } }); return `${r.status} ${r.headers.get("content-range")} len=${(await r.arrayBuffer()).byteLength}`; });
await attempt("presigned GET Range 500- (want 416)", async () => { const r = await fetch(getSigned, { headers: { Range: "bytes=500-" } }); return `${r.status} ${r.headers.get("content-range")}`; });
const putSigned = await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: `${key}.signed` }), { expiresIn: 60 });
await attempt("presigned PUT", async () => `${(await fetch(putSigned, { method: "PUT", body: "hello" })).status}`);
const signedLen = await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: `${key}.len`, ContentType: "image/png", ContentLength: 5 }), { expiresIn: 60, signableHeaders: new Set(["content-type", "content-length"]) });
await attempt("presigned PUT, signed length 5, send 5 (want 200)", async () => `${(await fetch(signedLen, { method: "PUT", body: "12345", headers: { "Content-Type": "image/png" } })).status}`);
await attempt("presigned PUT, signed length 5, send 6 (want 4xx)", async () => `${(await fetch(signedLen, { method: "PUT", body: "123456", headers: { "Content-Type": "image/png" } })).status}`);
await attempt("presigned PUT, signed type png, send text/plain", async () => `${(await fetch(signedLen, { method: "PUT", body: "12345", headers: { "Content-Type": "text/plain" } })).status}`);
await attempt("presigned PUT used on a different method (GET)", async () => `${(await fetch(putSigned)).status}`);
const shortUrl = await getSignedUrl(client, new GetObjectCommand({ Bucket, Key: `${key}.range` }), { expiresIn: 1 });
await new Promise((r) => setTimeout(r, 2500));
await attempt("presigned GET after 1s expiry (want 403)", async () => `${(await fetch(shortUrl)).status}`);
await attempt("presigned GET with tampered key (want 403)", async () => `${(await fetch(getSigned.replace(".range", ".other"))).status}`);

await attempt("Multipart create/part/list/abort", async () => {
  const c = await client.send(new CreateMultipartUploadCommand({ Bucket, Key: `${key}.mpu` }));
  const p = await client.send(new UploadPartCommand({ Bucket, Key: `${key}.mpu`, UploadId: c.UploadId!, PartNumber: 1, Body: Buffer.alloc(5 * 1024 * 1024, 1) }));
  const l = await client.send(new ListPartsCommand({ Bucket, Key: `${key}.mpu`, UploadId: c.UploadId! }));
  const open = await client.send(new ListMultipartUploadsCommand({ Bucket, Prefix: "probe/" }));
  await client.send(new AbortMultipartUploadCommand({ Bucket, Key: `${key}.mpu`, UploadId: c.UploadId! }));
  const after = await client.send(new ListMultipartUploadsCommand({ Bucket, Prefix: "probe/" }));
  return `etag=${p.ETag} parts=${l.Parts?.length} openBefore=${open.Uploads?.length ?? 0} openAfter=${after.Uploads?.length ?? 0}`;
});
await attempt("PutBucketLifecycle AbortIncompleteMultipartUpload", async () => {
  await client.send(new PutBucketLifecycleConfigurationCommand({ Bucket, LifecycleConfiguration: { Rules: [{ ID: "abort-mpu", Status: "Enabled", Filter: { Prefix: "" }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } }] } }));
  const got = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket }));
  return `read back rules=${got.Rules?.length} abortDays=${got.Rules?.[0]?.AbortIncompleteMultipartUpload?.DaysAfterInitiation}`;
});
await attempt("HEAD object ETag/size", async () => { const h = await client.send(new HeadObjectCommand({ Bucket, Key: key })); return `${h.ETag} ${h.ContentLength}`; });
for (const k of [key, `${key}.new`, `${key}.copy`, `${key}.range`, `${key}.signed`, `${key}.len`]) await client.send(new DeleteObjectCommand({ Bucket, Key: k })).catch(() => undefined);
console.log("\nDone.");
