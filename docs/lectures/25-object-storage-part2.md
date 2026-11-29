# Video 25 — Object Storage - Everything You Need to Know: Part - 2

- Video URL: https://www.youtube.com/watch?v=iWrVCxexUWY
- Playlist position: 25 in EventHub's sequence (course video numbered 24).
- Date: 2026-11-29.
- Learning status: Complete (explicit owner GitHub upload request).
- Implementation status: Not started.
- Source verification: title and chapter outline rechecked during documentation. Partial transcript-derived material informed the learning session; the full original recording/transcript was not independently reviewed. These are teaching notes, not a verbatim transcript. EventHub design, failure recovery, and illustrative calculations are supplementary engineering guidance.

## Learning objectives

- Explain why large single-request uploads become impractical and how multipart upload works.
- Choose part size and bounded concurrency; recover from interrupted uploads.
- Distinguish ETags from explicit integrity checksums.
- Separate control-plane authorization from data-plane transfers using presigned URLs.
- Explain private downloads, CDN cache keys, range requests, segmented video and storage costs.
- Design recoverable asset state across PostgreSQL and object storage.

## Concepts and internal mechanisms

### 1. Why single PUT stops scaling

A proxied 2 GB upload sends roughly 2 GB into and 2 GB out of the API. Streaming limits buffering but not bandwidth, sockets or transfer time. A direct single PUT avoids proxy bandwidth, but an interrupted request typically requires retransmitting the entire object. A single S3 PUT also has a provider-specific size ceiling (traditionally 5 GB; verify the actual provider limits). Multipart adds independent retries, parallelism and progress reporting. For small images a single PUT/POST is simpler.

### 2. Multipart upload

CreateMultipartUpload establishes an upload ID for a key; UploadPart associates bytes and a part number with that ID and returns an ETag. Parts may finish out of order. CompleteMultipartUpload supplies the ordered part numbers and ETags; storage assembles the completed object. AbortMultipartUpload cancels the operation. ListParts permits inspection of uploaded parts (paginate when needed). A part number can be uploaded again, replacing that part. Parts are not independently published objects.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Storage
    C->>S: CreateMultipartUpload
    S-->>C: Upload ID
    par Independent transfers
        C->>S: UploadPart 1
        S-->>C: ETag 1
    and
        C->>S: UploadPart 2
        S-->>C: ETag 2
    end
    C->>S: Complete with part numbers and ETags
    S-->>C: Completed object
```

For a 1,000 MB file divided into ten 100 MB parts, failure of the final part after nine successful uploads means retransmitting up to 100 MB rather than the entire 1,000 MB. This is illustrative, not benchmark evidence.

### 3. Part sizing and bounded concurrency

S3 general-purpose multipart uploads allow up to 10,000 parts, each normally 5 MiB to 5 GiB except the last, which may be smaller. Choose a part size at least max(5 MiB, ceil(file size / 10,000)), subject to provider constraints and rounding. The maximum permitted object size is a separate provider limit. Consider multipart for large objects (AWS suggests around 100 MB). For 60 GiB, 5 MiB yields 12,288 parts, so it exceeds the cap; rounding up to 7 MiB works. Small parts increase requests and overhead; large parts increase retry cost and memory. Limit active uploads, e.g. 3–5 initially, and measure rather than assuming more concurrency is faster. Use bounded retries, backoff, cancellation and memory-aware file slicing/streams.

### 4. ETags and data integrity

An ETag identifies a representation and is not always the MD5 of the complete object. In a conventional S3 multipart MD5 example, concatenate binary MD5 digests of each part, hash that concatenation and append a hyphen plus part count. This is not a universal rule across encryption modes and providers. Keep each returned ETag as an opaque completion token. For independent integrity validation use an explicit supported checksum algorithm and checksum type (full-object versus composite), not an assumed ETag hash. A checksum does not prove that an uploaded file is safe or that it meets business rules.

### 5. Abandoned multipart uploads

Uploaded parts remain stored and can accrue charges even if no completed object appears in ordinary object listings. Cancel explicit abandonment with AbortMultipartUpload; configure lifecycle expiration for incomplete multipart uploads (e.g. seven days as an illustrative policy). Monitor open uploads and cleanup failures. A lifecycle rule for incomplete uploads does not delete completed orphan objects; database reconciliation is also needed. Account for concurrent in-flight part requests when aborting and verify cleanup under the chosen provider.

### 6. Presigned direct multipart architecture

The API authorizes the uploader and owns the object key, upload ID, state, expected size and quota. The client receives short-lived signed URLs for specific part uploads; it sends bytes directly to storage and reports the returned ETags. The API validates the completion request and owns finalization and asset attachment.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as EventHub API
    participant D as PostgreSQL
    participant S as S3-compatible storage
    C->>A: Initialize upload
    A->>A: Authorize and enforce policy
    A->>D: Persist upload intent
    A->>S: Create multipart upload
    S-->>A: Upload ID
    A->>D: Persist ID and part plan
    A-->>C: Upload handle and signed part URLs
    C->>S: PUT parts directly
    S-->>C: Part ETags
    C->>A: Complete with part list
    A->>S: Verify parts and complete
    A->>S: Verify object and content
    A->>D: Mark READY and attach
    A-->>C: Asset metadata
```

Control plane: API and database decide authorization and business state. Data plane: storage handles file bytes. Presigned URLs are scoped bearer capabilities, often reusable until expiry; never expose signing secrets, log full URLs or trust user-supplied keys. Expiration prevents new authorized requests after the applicable deadline, but does not necessarily terminate a transfer already underway. Browser CORS must permit the required methods/headers and expose ETag; CORS is not authentication. A signed PUT does not by itself enforce an arbitrary claimed size; enforce supported signed conditions where practical, validate actual size/parts and apply quota/cleanup safeguards. A signed POST policy is useful for small uploads with content-length-range constraints.

### 7. Resume after interruption

Persist the asset ID, key, upload ID, owner, part plan and expected file identity. On resumption, authorize again and reconcile known successful parts with storage via ListParts; issue new URLs only for needed parts. The client must still have access to the same local file; verify identity rather than mixing parts from two different files. Refresh expired URLs without restarting a valid multipart operation. Handle missing/aborted uploads and stale part ETags explicitly.

### 8. Downloads and CDN caching

Public objects are suitable only for deliberately public data. Private objects can be delivered with short-lived presigned GET after authorization. A CDN in front of private storage can serve repeatedly requested bytes near clients; protect the origin against direct bypass. Proxying through the API may be justified for inline transformation or a stricter access model, but it adds bandwidth and connection load.

Unique signature query parameters can fragment cache keys, making identical objects appear distinct. For example, three authorized clients with different signatures may produce three origin misses when all query parameters enter the cache key. Separating edge authorization from the cache key can yield one miss and two hits for that simplified example. Use CDN-native signed URLs/cookies or an equivalent secure edge authorization scheme. Never simply omit signatures from the cache key without validating authorization before every delivery, including cache hits. Use immutable/versioned keys where possible.

### 9. Range requests

A byte-range GET reads a subset of an existing representation, independent of the multipart upload boundaries.

```http
GET /video.mp4 HTTP/1.1
Range: bytes=1000-1999
```

A supporting server returns 206 Partial Content with Content-Range: bytes 1000-1999/10000 and Content-Length: 1000 for a 10,000-byte object. An unsatisfiable range returns 416 with Content-Range: bytes */10000 when applicable. A server may ignore a range and return the full representation. Use validators (e.g. If-Range with a suitable strong ETag) when resuming to avoid combining different versions. Seeking uses media/container indexes; a playback time is not generally a simple byte offset. Parallel downloads need consistent representation identity and bounded concurrency.

### 10. Segmented streaming, HLS and DASH

A transcoding/packaging worker produces multiple bitrate representations and addressable media segments plus manifests (HLS .m3u8 or DASH .mpd). The player selects segments according to measured bandwidth, buffer and device capabilities. Segment boundaries should permit safe representation switching. The storage service simply stores objects or byte-addressable resources; it does not transcode, choose quality or interpret video. A CDN can cache segments. A hosted video platform is often a better choice when streaming is a secondary feature.

```mermaid
flowchart LR
    U[Original video] --> W[Transcode and package]
    W --> M[Manifest]
    W --> H[High bitrate segments]
    W --> L[Low bitrate segments]
    M --> S[(Object storage)]
    H --> S
    L --> S
    S --> C[CDN]
    C --> P[Adaptive player]
```

Multipart is a transfer protocol for writing one object; media segmentation creates playable representations, while ranges read bytes from existing objects. They solve distinct problems.

### 11. Cost model

Storage charges depend on retained bytes and duration; operation charges depend on requests (including multipart parts); egress depends on transferred bytes and provider/network rules. A 1 GB object downloaded fully 10,000 times transfers 10 TB (decimal units). A 90% byte-weighted cache hit rate reduces origin transfer to about 1 TB in this simplified example, but CDN-to-client traffic and CDN charges remain. Provider pricing and cache policies vary. Monitor abandoned parts, request amplification and egress rather than optimizing storage price alone.

## Production behavior and failure scenarios

- Model PENDING, UPLOADING, VERIFYING, READY and FAILED/ABORTED (reuse or adapt existing asset states). Only verified READY assets are usable.
- A client-reported successful upload is not authoritative; verify actual storage identity, size, checksum where supported, and bounded content validation. HEAD metadata alone does not prove actual file type.
- Protect verified bytes from replacement by still-valid signed upload URLs: use conditional creation, version binding or immutable promotion as supported. Keep prior READY cover until the replacement is validated and attached.
- Serialize finalization and abort transitions, enforce ownership/quotas and make repeated complete requests safe. Handle storage timeout/ambiguous response and completion APIs that can report embedded errors; use the SDK's validated success semantics.
- Storage and PostgreSQL do not share an ACID transaction. Persist intent before transfer, keep unique object identity, and reconcile failures. If completion succeeds but DB update fails, a retry should inspect the expected object and validate it, not blindly recreate or re-upload. Do not treat NoSuchUpload alone as proof of success. Recover by verifying the object and atomically updating DB state, or enter a recoverable failure state if evidence is insufficient.
- Cleanup must not race with active uploads or attached assets. Use bounded state-aware reconciliation and storage lifecycle rules; distinguish unfinished parts from completed orphans.
- Use safe structured logs and metrics for upload status, duration, bytes, errors and cleanup; never leak signed URLs or credentials.

## Discussion and misconceptions

No further learner questions were recorded before the upload request. The final question asked what happens if storage completes multipart upload but the API crashes before marking the asset READY in PostgreSQL. The learner did not submit an answer. The recovery design above is supplemental mentor guidance, not a claimed learner response.

Common misconceptions: direct upload is not unauthenticated upload; presigned URLs are not necessarily single-use; ETags are not universal full-file hashes; a completed storage object is not automatically a usable business asset; unlimited concurrency is not inherently faster; CDN caching does not replace authorization; upload parts and streaming segments are different things.

## Key takeaways and references

The backend should control the data, not necessarily transport it. Use single uploads for small files, multipart for large or unreliable transfers, signed downloads for private assets, CDN caching for repeated delivery, ranges for partial reads, and adaptive streaming only when product requirements justify it.

- [Original lecture and chapter outline](https://www.youtube.com/watch?v=iWrVCxexUWY)
- [Secondary transcript-derived material](https://www.usetranscribe.io/yt/iWrVCxexUWY/object-storage-part-2)
- [S3 multipart overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html)
- [Multipart limits](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)
- [Presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
- [Object integrity](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity.html)
- [Incomplete multipart lifecycle cleanup](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html)
- [CloudFront private content](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html)
- [HTTP range semantics](https://www.rfc-editor.org/rfc/rfc9110.html#name-range-requests)

## EventHub practical assignment — coding agent handoff

**Prerequisite:** Lecture 24's object storage implementation was not started according to the progress tracker at documentation time. Complete that increment with owner approval before adding this one. Inspect the existing asset model, storage adapter, authorization, event visibility, cache invalidation, config, shutdown and test infrastructure. Preserve prior behavior.

**Problem and learning goal:** Transfer bytes directly between a client and local S3-compatible storage while keeping authorization, validation and state in EventHub. Learn multipart recovery and private retrieval without building a production video platform.

**Scope and expected behavior:** Extend the existing cover workflow with signed single-upload authorization and verified finalize; reuse existing domain rules and keep the bucket private. Demonstrate multipart/resume on a bounded synthetic large-file lab rather than expanding allowed cover sizes or adding a public video feature. Add private signed GET for an authorized asset/lab object. No real customer files or paid provider. Use a CLI or tiny disposable client, not a frontend application.

Proposed route names (adapt to code, not existing contract claims): POST /uploads/init, POST /uploads/:id/parts, GET /uploads/:id, POST /uploads/:id/complete, DELETE /uploads/:id, GET /assets/:id/download. Persist asset/upload ID, unique key, expected type/size, part plan, ownership, state and timestamps as needed. Keep temporary signatures out of persistence/logs. Reuse existing asset states rather than introducing a parallel model.

**Experiments and observable acceptance criteria:**

- Authorized owner receives a scoped signed upload URL; unauthenticated and wrong-owner requests cannot initialize, sign, inspect, finalize, abort or download another owner's private asset. Respect existing published-event visibility.
- Upload a valid cover directly; API does not transport full file bytes on the upload path (bounded verification reads may still be necessary). Reject empty, malformed, unsupported and oversized data; never publish an unverified object. Validate actual data, not just MIME/claimed size; protect READY bytes from URL replay/overwrite.
- For a synthetic file large enough for several valid parts (e.g. 64 MiB), use bounded concurrent transfers. Interrupt after confirmed parts and resume only missing parts; verify final byte integrity. Demonstrate invalid part plan and missing/wrong ETag behavior.
- Generate an intentionally short-lived URL and show a new request after expiry is rejected; test renewal, wrong key/method, and absence of signing credentials in client output/logs.
- Repeat finalize without duplicate attachments; simulate storage completion followed by database failure or ambiguous response, and recover safely by verifying the expected object. Preserve the old cover if replacement fails.
- Abort an incomplete upload and demonstrate state-aware cleanup of abandoned parts; verify lifecycle support/configuration for the chosen local provider or document a safe equivalent and limitations. Test completed orphan cleanup separately, without deleting active/attached data.
- Demonstrate direct private GET, 206 for a valid range and 416 for an unsatisfiable range, with byte-level verification.
- Compare API-proxied streaming vs direct transfers under matched synthetic workloads: record actual API ingress/egress, RSS, latency, throughput, errors, environment, settings and validation traffic. No fabricated benchmark results.
- Run relevant event/auth/cache/booking and storage regressions and typecheck; document commands, outcomes and limitations. Learning completion does not imply implementation success.

**Edge cases:** client disconnect, lost response, expired URL, duplicate part, different file on resume, oversize/quota abuse, abort racing with complete, concurrent cover replacement, storage/DB outage, stale cache, shutdown and cleanup races.

**Deferred:** CDN deployment, actual video upload product feature, transcoding, HLS/DASH serving, ticket PDF generation, broad media-management abstractions, frontend and paid infrastructure. Do not advance implementation without owner approval.

## Learning completion (ChatGPT)

- [x] Owner explicitly requested GitHub upload (2026-11-29).
- [x] Concepts, limitations, discussion and assignment documented.
- [x] Learning status to be recorded independently in docs/PROGRESS.md as part of this documentation update.

## Implementation evidence (coding agent)

Status: implemented and verified by the commands below; **owner confirmed 2026-11-29**. Date: 2026-11-29. Decision record: [ADR-024](../decisions/024-direct-and-multipart-uploads.md) (accepted). Prerequisite: lecture 24 implemented first (commit `feat(lecture-24)`, [evidence](24-object-storage.md#implementation-evidence-coding-agent)). Environment: Node v24.22.1, PostgreSQL 17 and RustFS in local Docker, loopback, synthetic data only.

### What was built
- `migrations/009_direct_uploads.sql` extends the existing `assets` table (no parallel model): `mode`, `kind='lab'`, status `ABORTED`, the client's claim, multipart plan, `staging_key`, finalize lease.
- `src/storage/object-store.ts`: copy (create-only), multipart control (create / ListParts / complete / abort / list open uploads), presigned PUT / part / GET (content type and length are **signed**), lifecycle rules.
- `src/modules/assets/uploads.ts` + `uploads-controller.ts`: `POST /uploads/init`, `POST /uploads/:id/parts`, `GET /uploads/:id`, `POST /uploads/:id/complete`, `DELETE /uploads/:id`, `GET /assets/:id/download` (under `/api/v1`). Reconciliation extended (multipart, staging, stragglers). New config keys in `.env.example`. Scripts: `experiment:upload-lab`, `storage:init` (now also lifecycle).
- Proposed defaults applied (change if you disagree): signed upload URL 300 s, download URL 60 s, 8 MiB parts, 5 unfinished uploads per user, lab ceiling 256 MiB, intent expiry 1 h.

### Acceptance criteria
| Criterion | Evidence |
| --- | --- |
| Owner gets a scoped signed URL; unauthenticated / wrong-owner cannot init, sign, inspect, finalize, abort or download | `test/uploads.test.ts`: 401 on all six routes; attendee and other organizer 403 on init; another user gets 404 on inspect/sign/complete/abort and on lab download (state unchanged); covers of public events are readable by any authenticated user |
| Direct valid cover; API does not carry the bytes; bad/oversized/unsupported rejected; READY bytes protected from URL replay | single-upload tests: init returns no bytes, the client PUTs to storage, the API only reads for verification; checksum mismatch, text renamed to PNG, nothing uploaded, wrong length and wrong content type (refused by the signature) all end FAILED/refused with the old cover intact; replaying the still-valid URL after READY lands on staging and the served cover is unchanged; swapping staging before finalize is caught (the copy is what is verified) |
| 64 MiB multipart, bounded concurrency, interrupt, resume only missing parts, integrity, invalid plan, missing/wrong ETag | `npm run experiment:upload-lab` (below) and tests on a 20 MiB object (3 parts): concurrency 2, ListParts-driven resume, bad plan (0, 4, empty, 1.5, 21 numbers, unknown key) 422, different file 409 `FILE_MISMATCH`, missing part / unknown part / wrong ETag 422 and the upload stays PENDING and can still finish, wrong-length part refused by storage, corrupted part caught by the final SHA-256 |
| Short-lived URL expires; renewal; wrong key/method; no credentials in client output/logs | 1 s URL refused after 2.5 s (403); a tampered key and a GET on a PUT URL refused (403); multipart part URLs are re-signed per request; responses never contain the secret key, nothing signed is stored, captured request/job logs contain no `X-Amz`/signature/secret |
| Repeat finalize safe; storage-complete then DB/crash recovered by verifying the expected object; old cover preserved | concurrent finalize x6: one READY, one attachment; repeat returns the same asset; DB failure after copy (single) and a crash right after `CompleteMultipartUpload` (multipart, the upload id is already consumed) are both recovered by the retry that re-verifies the existing object; the previous cover is served throughout |
| Abort and state-aware cleanup; lifecycle; orphan cleanup | abort is idempotent, refuses READY, makes later part URLs useless, releases the parts (open-upload list empty); 12 abort-vs-complete races end consistently (READY with its object, or ABORTED with none); reconciliation aborts expired uploads, aborts stragglers with no live row, deletes staging orphans, and leaves live uploads and READY objects alone. Lifecycle rules are accepted and read back by RustFS; **enforcement was not verified** (needs days), so reconciliation does the explicit abort |
| Private GET, 206, 416, byte-level checks | test and lab: whole object SHA-256 identical; `Range: bytes=1000-1999` gives 206 with `Content-Range: bytes 1000-1999/N` and exactly those bytes; a range past the end gives 416 (this provider sends **no** `Content-Range`, unlike the RFC suggestion) |
| Matched comparison with actual numbers | below |
| Regression | below |

### `npm run experiment:upload-lab` (real API process, 64 MiB, 8 parts of 8 MiB, concurrency 3)
Crash after 4 confirmed parts (6 had landed because parts already in flight finish): the server reported `uploaded=[1..6] missing=[7,8]`; a different file was refused (`409 FILE_MISMATCH`); only the 2 missing parts (16 of 64 MiB) were sent; completing with a wrong ETag gave `422 etag-mismatch` without burning the upload; the real list gave `200 READY` with the server-verified SHA-256 equal to the local file (finalize 494 ms); signed GET returned 67,108,864 identical bytes; range 206 matched byte for byte; range past the end gave 416. API process cost for the whole upload: **read 64.0 MiB, wrote 0.0 MiB**, peak RSS 248 MiB (includes startup), 1.8 s end to end. The client script holds no storage credentials and its output does not contain the secret key.

### Proxied vs direct, matched (`npm run experiment:upload-memory`, 8 x 64 MiB, two runs; validation traffic included)
| Mode | Peak RSS (idle ~100 MiB) | API read / wrote | Time |
| --- | --- | --- | --- |
| buffer | 1059 / 1062 MiB | 512 / 512 MiB | 2.5-2.7 s |
| stream | 162 / 186 MiB | 512 / 512 MiB | 2.2-2.9 s |
| direct + API verification read | 218 / 235 MiB | 512 / **0** MiB | 2.8-3.3 s |

The honest reading: direct upload removes the API's **egress** and the client-bytes path through its sockets, but because finalize re-reads the whole object to hash it, ingress is the same as streaming and memory is slightly higher. The saving appears only if verification is cheaper than a full read (provider checksums, sampling), which is deferred. Without verification the earlier lecture 24 table showed ~0 / ~0 for the data path. Runs shared one machine with the load generator and RustFS; times are noisy and not a ranking. Not measured: CDN behaviour, real network, large concurrent multipart counts.

### Commands run
- `npm run typecheck`: clean.
- `npm test`: **402 tests; 402 pass on the final full run** (381 before this lecture; 21 new: 20 in `test/uploads.test.ts`, 1 config). One earlier full run had 401/402 with a timing-sensitive jobs test (`provider slower than the processing timeout...`); that file passes alone (17/17) and the next full run was 402/402. Same class as the flaky restart test noted in lecture 23. The migration-list test was updated for 009.
- `npm run migrate`, `npm run storage:init`, `npm run experiment:upload-lab`, `npm run experiment:upload-memory`, `npm run experiment:s3-probe` (now also checks that signed `Content-Length`/`Content-Type` are enforced: 403 on mismatch).

### Not done / limitations
- No browser CORS configuration on the bucket, no real-provider IAM, CDN, private cache keys, HLS/DASH or transcoding (deferred by the note); the lab object is not a product feature.
- Lifecycle enforcement, `If-None-Match` copy semantics and ranges were verified on RustFS only.
- Single-upload URLs are not renewed by an endpoint (re-init or presign again); multipart part URLs are re-signed on demand.
- Request bodies are capped at 16 KiB, which bounds the part list (about 250 parts).
- Process shutdown during finalize relies on the lease takeover (a retry re-verifies); no dedicated shutdown test.

- [x] Implementation or reproducible experiment.
- [x] Acceptance criteria demonstrated (exceptions listed above).
- [x] Negative cases and regression checks as applicable.
- [x] Implementation progress updated and learner confirmed (owner confirmed 2026-11-29).
