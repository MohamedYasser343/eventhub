# ADR-023: Event covers in S3-compatible object storage, streamed through the API

Status: Proposed (awaiting owner confirmation)
Date: 2026-11-29
Related lecture: [24 — Object Storage, Part 1](../lectures/24-object-storage.md)

## Context
An organizer must be able to attach a cover image to an owned event. Local disk breaks as soon as a second API instance exists or a container is replaced (reproduced with `npm run experiment:storage-multi`). The bytes therefore live in shared object storage; PostgreSQL keeps identity and state only. The two systems share no transaction.

## Options
1. Keep files on the API's disk (rejected: not shared, lost with the container, finite).
2. Store bytes in PostgreSQL `BYTEA` (valid for small data and atomic with the row; rejected here: images and later media burden database I/O, replication and backups; revisit with measurements).
3. **S3-compatible object storage, API-mediated streaming upload with bounded buffering** (chosen for this milestone).
4. Direct (presigned) upload from the client: studied in lecture 24, implemented in lecture 25 ([ADR-024](024-direct-and-multipart-uploads.md)).

## Decision
- **Provider for learning:** RustFS in `docker-compose.yml` (image pinned by digest, loopback only, console not published, credentials from `backend/.env`). Chosen because it was already available locally and the probe `npm run experiment:s3-probe` showed it supports the behaviour the design needs: conditional writes (412), presigned URLs, ranges, multipart, lifecycle configuration. It is a stand-in: durability, access control and lifecycle enforcement must be verified on a real provider before production.
- **Client:** official `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` rather than a hand-written SigV4 signer (request signing is security code we should not write ourselves). Behind a small `ObjectStore` interface (`put/get/head/delete/list`) so services never see the SDK. Checksums are calculated only when required (`WHEN_REQUIRED`) for S3-compatible services; bounded connect/request timeouts; SDK warnings are routed away from `console`.
- **Schema (migration 008):** `assets` (unique server-generated `object_key`, original filename as metadata only, sniffed `content_type`, `size_bytes`, `sha256`, status `PENDING → VERIFYING → READY | FAILED`, `READY → REPLACED`, `expires_at`) and `events.cover_asset_id`. A `CHECK` makes READY imply verified metadata. No URLs or secrets are stored.
- **API:** `PUT /api/v1/events/:id/cover` (raw image body, `Content-Length` required) and public `GET /api/v1/events/:id/cover`. Authorization (404/403) runs before any body byte is read; early rejections close the connection. 411 chunked, 413 over `COVER_MAX_BYTES` (5 MiB, proposed default), 415 type not allowlisted, 422 bytes not an acceptable image, 503 storage unavailable.
- **Verification from the actual bytes:** a pass-through Transform counts, hashes (SHA-256) and keeps the first 128 KiB and last 16 bytes; a bounded parser checks the PNG/JPEG/WebP container, dimensions (≤ 8192) and the format's end marker. The client's `Content-Type` is only an allowlisted claim and must agree with the bytes. The object's size is confirmed with `HEAD`.
- **Order of operations** (each crash point leaves a recoverable state): authorize → insert `PENDING` → stream to store → verify → `VERIFYING` → one transaction that locks the event row (`FOR UPDATE`), sets `READY`, repoints `cover_asset_id`, marks the previous cover `REPLACED` → delete the previous object after COMMIT.
- **Reconciliation** (`npm run storage:reconcile`, `modules/assets/reconcile.ts`): expire abandoned `PENDING/VERIFYING` rows, reclaim `FAILED/REPLACED` objects and rows, delete objects with no row only after a grace period. It relies on write order (row before object) so it can run during uploads.
- **Cache:** cover metadata is deliberately not part of the event JSON, so the cached public event and its ETag are unchanged and nothing needs invalidating. The cover has its own ETag (the SHA-256).

## Trade-offs and consequences
- The API carries every upload byte twice (in and out). Streaming bounds its memory, not its bandwidth; measured in the lecture note.
- Unrecoverable window: a process crash (or storage outage) between "bytes stored" and "row marked" leaves an object plus a `PENDING/VERIFYING` row. It is invisible to users and is reclaimed by reconciliation after `expires_at` (15 minutes) or by the orphan sweep.
- Deleting an event cascades its `assets` rows but cannot delete the objects: they become orphans for the sweep (learning simplification; an outbox/cleanup queue is the production answer).
- Only structure is checked, not decodability or harmlessness. Re-encoding images is deferred.
- Single provider, single bucket, no versioning, no CDN, no per-user quota.

## Evidence
`test/covers.test.ts`, `test/image.test.ts`, `test/storage-config.test.ts`; experiments `s3-probe`, `storage-multi-instance`, `upload-memory`. See the lecture 24 note.
