# ADR-024: Direct (presigned) and multipart uploads with server-side verification

Status: Proposed (awaiting owner confirmation)
Date: 2026-11-29
Related lecture: [25 — Object Storage, Part 2](../lectures/25-object-storage-part2.md); builds on [ADR-023](023-object-storage-covers.md)

## Context
Lecture 24 proxies upload bytes through the API (bounded memory, but every byte crosses the API twice). Lecture 25 separates the **control plane** (EventHub: authorization, intent, signing, verification, attachment) from the **data plane** (client ↔ storage). Presigned URLs are bearer capabilities: reusable until they expire, not single-use, and a signed PUT does not by itself prove what was uploaded.

## Decision
- **Same model, extended** (migration 009): the `assets` table gains `mode` (`proxied|single|multipart`), `kind='lab'`, status `ABORTED`, the client's claim (`expected_size/sha256/type`), the multipart plan (`upload_id`, `part_size`, `part_count`), `staging_key`, and a finalize lease (`verifying_since`). No signed URL is ever stored or logged; responses carrying one are `Cache-Control: no-store`.
- **Routes** (adapted from the suggestion): `POST /uploads/init`, `POST /uploads/:id/parts`, `GET /uploads/:id`, `POST /uploads/:id/complete`, `DELETE /uploads/:id`, `GET /assets/:id/download` (all under `/api/v1`, authenticated). A non-owner (non-admin) gets 404, not 403, on everything keyed by asset id (ids are sequential; 403 would confirm existence). `init` keeps the lecture 24 contract (404/403 on the event).
- **Cover (single signed PUT) uses a staging key.** The signed URL targets `staging/<uuid>` with the content type and length **signed** (verified against RustFS: a different length or type is refused). `complete` copies staging → a fresh final key with `If-None-Match: *`, then verifies the **final** object (size, SHA-256 against the client's claim, PNG/JPEG/WebP structure) and only then attaches via the same locked transaction as lecture 24. The final key is never signed for PUT, so a replayed URL cannot overwrite verified bytes, and swapping the staging object before finalize is detected because the copy is what gets verified.
- **Multipart (lab object, ≤ `LAB_MAX_BYTES`)** goes straight to the final key; the upload id is consumed by `CompleteMultipartUpload`, which kills outstanding part URLs. Part size = max(8 MiB, ceil(size/10,000) rounded to MiB); every part URL signs its exact `Content-Length`. Part URLs are issued per request (`≤ 20`), so expired ones are simply re-requested. The client must re-present the file's SHA-256 and size on every signing request (`409 FILE_MISMATCH` otherwise): resuming with a different file cannot splice foreign parts.
- **Resume reads the truth from storage:** `GET /uploads/:id` returns `ListParts` (and the missing numbers); the database holds the plan, not the progress. A part list with a missing part or wrong ETag/size is a fixable `422` that does not consume the upload.
- **State machine & races:** `PENDING → VERIFYING` (claim, only while unexpired) `→ READY`; `PENDING → ABORTED`; any failure → `FAILED`. Claim and abort are conditional `UPDATE`s, so abort-vs-complete and complete-vs-complete have exactly one winner. `complete` is idempotent (READY returns the same asset). A finalize that died leaves `VERIFYING`; after a 30 s lease the next call takes over and **verifies the expected object** instead of re-running or failing on `NoSuchUpload`.
- **Quota:** at most `UPLOAD_MAX_ACTIVE` (5) unfinished uploads per user, checked under a per-user advisory lock.
- **Cleanup:** `reconcileAssets` now also aborts multipart uploads of dead rows, deletes staging objects, sweeps `staging/` orphans and aborts open multipart uploads that no live row owns (parts still arriving while an abort ran). `npm run storage:init` also installs lifecycle rules (abort incomplete multipart after 7 days, expire `staging/` after 1 day); RustFS accepts them but **enforcement was not verified**, so reconciliation does the explicit aborting.
- **Downloads:** `GET /assets/:id/download` returns a 60 s signed GET for a READY asset: covers for any authenticated user (public events), everything else owner/admin. Ranges are served by the storage service (206; its 416 omits `Content-Range`).

## Trade-offs and consequences
- Verification still **reads** every byte once (the API hashes the final object). In the matched experiment the direct path writes ~0 bytes but reads as many as the proxied path ingests; peak RSS is similar to streaming. Removing that read needs provider checksums or sampled verification (deferred).
- Staging adds a server-side copy (cheap on S3, it costs I/O on some providers) in exchange for replay safety; `If-None-Match` on copy was verified on RustFS only.
- A 16 KiB JSON body cap bounds part lists (≤ ~250 parts); fine for the lab object, a real large-file feature would raise it deliberately.
- Browser CORS for the storage bucket, CDN/private-cache keys, transcoding, HLS/DASH, resumable *client* UI and real provider IAM are deferred; no frontend was built (disposable CLI only).
- Lab objects are synthetic; no video feature exists.

## Evidence
`test/uploads.test.ts` (20 tests), `npm run experiment:upload-lab` (64 MiB crash/resume against a real API process), `npm run experiment:upload-memory` (matched proxied vs direct, validation traffic included), `npm run experiment:s3-probe`. See the lecture 25 note.
