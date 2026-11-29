# Video 24 — Object Storage - Everything You Need to Know: Part -1

- Video URL: https://www.youtube.com/watch?v=Ie0TjKI9cDI
- Playlist position: 24 in the EventHub sequence (course video numbered 23; scaling spans two videos).
- Date: 2026-11-29.
- Learning status: Complete (owner explicitly requested GitHub upload).
- Implementation status: Not started.
- Sources: video title and chapter outline rechecked during documentation; partial third-party transcript material was available during the learning session. Neither the full recording nor the complete transcript was independently reviewed. This is a synthesis of the teaching discussion, not a verbatim lecture summary. Supplemental design and examples are identified below.

## Learning objectives

- Explain why local file persistence breaks when API instances are replaced or scaled horizontally.
- Choose block, file or object storage based on access patterns.
- Explain keys, metadata, buckets, distributed durability, consistency and conditional writes.
- Trace buffered, streamed and direct uploads, including security and bandwidth trade-offs.
- Reason about failure between object storage and PostgreSQL without assuming a shared transaction.

## Concepts and internal mechanisms

### 1. Start with the naive design

A client uploads an event cover to the API; the API writes to its local uploads directory and stores the path in PostgreSQL. This works on one durable host, but a second instance cannot necessarily see that file. Ephemeral container filesystems, finite disks, backups, concurrent transfers, download traffic and host failure compound the problem. A persistent volume survives some replacements but does not automatically share data across hosts. A shared filesystem is a valid alternative where POSIX semantics are needed.

```mermaid
flowchart TD
    C[Client] --> L[Load balancer]
    L --> A[API A]
    L --> B[API B]
    A --> DA[Disk A: cover.jpg]
    B --> DB[Disk B: no cover.jpg]
```

Move durable bytes outside the API process. Instances become interchangeable with respect to assets, and compute and storage can scale independently.

```mermaid
flowchart TD
    C[Client] --> L[Load balancer]
    L --> A[API A]
    L --> B[API B]
    A --> P[(PostgreSQL: business data and keys)]
    B --> P
    A --> S[(Object storage: file bytes)]
    B --> S
```

### 2. Storage models

| Model | Addressing and operations | Appropriate use |
| --- | --- | --- |
| Block | Numbered blocks; filesystem or database manages layout and updates | Database volumes, disks |
| File | Hierarchical path, file operations, partial writes | Shared directories, POSIX workloads |
| Object | Bucket and key; PUT, GET, HEAD, DELETE, LIST over an API | Media, backups, static assets |

Object stores normally replace an object rather than mutate arbitrary bytes in place. Range reads are possible. PostgreSQL can store bytes (e.g. BYTEA) and provide atomic business/byte updates; for large or abundant assets that may burden database I/O, replication and backups. Choose based on measured workload, not a blanket prohibition.

### 3. Objects and keys

An object comprises its key, bytes and metadata. Metadata may include content type, size, modification time, version, checksum and custom fields. An ETag is an opaque validator, not universally an MD5 checksum. A bucket is a logical namespace. In conventional S3 general-purpose buckets, slashes in keys are prefixes, not actual parent directories.

Use server-generated unique keys, e.g. events/42/covers/<uuid>.jpg, rather than trusting original names or client-supplied paths. Store the display filename separately; sanitize it when rendering or constructing headers. Retain object keys instead of temporary signed URLs in PostgreSQL. Avoid overwrites unless intentional; a fresh key also avoids stale CDN content when replacing a cover. Do not add random prefixes blindly: consult provider guarantees and observe actual throttling.

### 4. Behind the interface

A conceptual metadata plane resolves keys, checks authorization and locates versions/data; a data plane persists and retrieves bytes. This diagram describes general distributed storage ideas, not the private implementation of any specific vendor.

```mermaid
flowchart TD
    R[GET bucket/key] --> M[Metadata lookup and access check]
    M --> D[Data retrieval]
    D --> N1[Storage node 1]
    D --> N2[Storage node 2]
    D --> N3[Storage node 3]
    D --> C[Return bytes]
```

Replication keeps multiple full copies: three copies of 100 MB consume approximately 300 MB. Erasure coding divides data into fragments and adds parity; an illustrative 4+2 layout consumes roughly 150 MB for 100 MB of data and can tolerate two missing fragments given suitable placement and coding. It trades computation and reconstruction complexity for lower storage overhead. Real overhead varies.

Durability is the likelihood data survives; availability is the ability to access it when requested. Redundancy does not substitute for access controls, recovery testing or backups against accidental deletion. S3 Standard is designed for eleven nines of durability; this is not a guarantee for a single local container.

### 5. Consistency and conditional writes

Amazon S3 provides strong read-after-write consistency for successful object writes/deletes and listing; other providers may differ. A CDN can still serve cached content. Strong consistency does not make multiple operations atomic.

Supplement from the verified video chapter outline (not fully explored in the earlier discussion): conditional writes avoid a check-then-write race. With supported S3 operations, If-None-Match: * requests creation only if the object does not exist; If-Match uses an expected ETag to avoid overwriting a changed object. A failed precondition can return 412. Handle concurrent conflict responses according to the provider contract. This is optimistic concurrency control at the object boundary, not a PostgreSQL transaction.

### 6. Upload architectures and backpressure

With an API-proxied upload of a 500 MB file, the API receives and sends approximately 500 MB each, even if streaming. Full buffering retains the file before forwarding it; ten concurrent 500 MB uploads could retain 5 GB of payload alone. Streaming uses bounded buffers and forwards bytes as they arrive. If the storage consumer is slower than the producer, backpressure must slow the reader; merely using streams does not ensure a fixed memory ceiling. SDK multipart queues, socket buffers and concurrency influence actual RSS.

The direct-upload design separates authorization/control messages from byte transfer:

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as PostgreSQL
    participant S as Object storage
    C->>A: Request upload authorization
    A->>A: Check ownership, quota, type and size
    A->>D: Create PENDING asset
    A-->>C: Short-lived signed upload URL
    C->>S: PUT file bytes
    S-->>C: Upload response
    C->>A: Confirm asset
    A->>S: Verify existence and attributes
    A->>D: Mark READY if verified
    A-->>C: Asset metadata
```

A presigned URL authorizes a specific operation and key for a limited time using the server's signing credentials without exposing the secret. The storage service validates the signature and applicable policy. The URL is a bearer capability; it may be reusable until expiry and should not appear in logs. A signed PUT does not automatically enforce the size the client claimed. A signed POST policy can enforce a content-length range and field constraints. Content-Type is client-controlled and does not prove file contents. Browser direct uploads also require narrowly scoped storage CORS; CORS is not authorization. These direct-upload mechanisms are studied now and implementation is deferred to the next increment.

### 7. Cross-system consistency

PostgreSQL and object storage do not share an ACID transaction. Upload success followed by database failure leaves an orphan; database success followed by upload failure can leave a broken reference. Model asset state explicitly.

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> VERIFYING: bytes uploaded
    VERIFYING --> READY: validation succeeds
    VERIFYING --> FAILED: invalid or failed
    PENDING --> FAILED: expired or aborted
```

Only READY assets are exposed as usable. Verify actual size and content; keep any existing READY cover intact until a replacement is ready and attached. Best-effort compensating deletion is not guaranteed to succeed, so record and reconcile failed cleanup. A bounded, retry-safe cleanup process can reclaim expired pending uploads and unreferenced objects; avoid deleting in-flight uploads or a newly attached object by checking state and age with concurrency-safe transitions. For direct uploads, expiration/replay and possible overwrites after verification need particular attention (unique keys plus conditional writes or version binding/immutable promotion where supported).

## Production behavior and failure scenarios

- Private storage by default; authorize access using event ownership and publication rules. Never expose signing secrets or use a public write bucket.
- Validate request size before and during streaming; validate actual image bytes using safe bounded parsing, allowlist supported formats, avoid serving active content as trusted HTML. Cancel failed/aborted streams and apply timeouts.
- Handle storage outage with the existing safe error contract; do not report success or publish a broken image. Avoid retries that overwrite unrelated data.
- Monitor upload latency, failures, bytes, memory and orphan cleanup without leaking signed URLs or sensitive metadata.
- Storage cost includes bytes retained, requests, transfers and possibly retrieval charges. CDN caching can reduce repeated origin reads; this is supplementary architecture, not a requirement for this milestone.
- Local S3-compatible storage is a learning environment; provider compatibility, durability, access controls and lifecycle behavior must be verified before production.

## Discussion and misconceptions

No additional learner questions were recorded before the explicit upload request. The teaching session posed an unanswered scenario: 1,000 simultaneous direct uploads; a client successfully uploads but closes the browser before confirmation. The design direction is to persist pending intent before transfer, verify storage independently, and reconcile expired pending records; never trust a client confirmation alone. Whether to recover and attach an abandoned upload or delete it is a product decision, not an automatic consequence of storage success.

Common misconceptions: a local persistent volume is not automatically shared; storage durability is not availability; streaming does not remove API bandwidth; signed URLs are not necessarily single-use; ETags are not universal content hashes; a strong-consistency storage service does not provide a distributed transaction with the database.

## Key takeaways and references

- Separate compute from durable file storage, and business metadata from bytes.
- Pick storage from access patterns, preserve ownership and validate at trust boundaries.
- Keep object identity stable and writes/cleanup safe under concurrency.
- Stream with backpressure before optimizing to direct uploads.
- Model cross-system failure explicitly; measure performance instead of assuming gains.

Sources:
- [Original lecture and chapter outline](https://www.youtube.com/watch?v=Ie0TjKI9cDI)
- [Secondary transcript-derived material](https://www.usetranscribe.io/yt/Ie0TjKI9cDI/object-storage-basics) (not a fully verified transcript)
- [Amazon S3 user guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html)
- [Presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
- [Conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [POST policy](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html)

## EventHub practical assignment — coding agent handoff

**Problem and learning goal:** Enable an organizer to upload a cover image for an owned event, keeping actual bytes in shared object storage so multiple API instances and restarts do not lose access. Understand streaming and non-atomic storage/database operations.

**Scope:** Inspect the current native Node/TypeScript application, existing auth, event model, migrations, config, error handling, caching, test infrastructure and recent booking implementation before making changes. Choose a local S3-compatible service with a persistent volume; keep credentials server-side and local configuration validated. No paid provider or frontend required. Introduce the smallest useful storage adapter for put/get/head/delete and reuse existing application boundaries. Add an asset record (ID, event ID, unique object key, original filename if needed, content type, size, status, timestamps); exact schema and routes depend on current code. Start with one cover per event. API-mediated bounded streaming upload and authorized retrieval; existing published-event visibility rules apply. A proposed 5 MiB image limit is an exercise default, subject to owner approval. Avoid broad file-management abstractions. If event detail caching includes cover metadata, invalidate the relevant cache only after a successful attachment.

**Incremental exercise:** First reproduce the local-disk multi-instance failure with a disposable fixture; then implement shared storage and trace upload, verification and attachment. Compare a disposable full-buffering baseline against bounded streaming under matched safe concurrency. Record actual RSS, throughput, latency, errors, environment and settings; do not use the theoretical numbers above as benchmark evidence. Use synthetic assets only.

**Acceptance criteria:**

- Authenticated organizer can upload and retrieve an allowed image for an owned event; unauthorized, unauthenticated and wrong-owner requests are rejected without unauthorized storage mutation.
- Actual bytes reside in object storage; database records refer to unique keys and metadata, never expiring URLs or secrets.
- File remains accessible after API replacement/restart and through a second API instance, with byte integrity verified (e.g. checksum).
- Enforce size and content allowlist using actual bytes; reject empty, malformed, oversize and unsupported images. Handle client disconnects with bounded resources.
- Only verified assets become READY; upload or database failures never expose a broken reference. Existing cover remains usable when replacement fails.
- Simulate storage unavailable and database failure after upload; verify controlled error and compensation or observable recoverable cleanup state. Document the residual crash window and test a minimal safe reconciliation procedure (manual or automated depending on existing infrastructure).
- Distinct uploads with the same original filename do not collide; concurrent replacements leave at most one active cover and do not delete the winning cover.
- Demonstrate buffering versus streaming with actual measurements; explain backpressure and observed limitations.
- Preserve existing event, auth, cache and booking behavior; run relevant regression tests and typecheck. Record commands/results, including anything not run.

**Edge cases:** expired pending intent, partial upload, duplicate requests, stale cover cache, concurrent replacement/delete, storage timeout, DB commit failure, malformed metadata, process shutdown while streaming, and cleanup racing with attachment. Use existing graceful-shutdown strategy and bounded timeouts.

**Deferred:** direct/presigned upload implementation, private signed downloads, resumable/multipart large-file upload, video/range handling, CDN deployment, ticket PDF generation, generalized media management, and frontend. The direct-upload lifecycle above is conceptual preparation. Do not advance to the next implementation milestone without owner approval.

## Learning completion (ChatGPT)

- [x] Owner explicitly requested upload of the completed learning notes (2026-11-29).
- [x] Concepts, source limitations, discussion and assignment documented.
- [x] Learning status updated independently in docs/PROGRESS.md.

## Implementation evidence (coding agent; initially pending)

No implementation or tests were performed in this documentation session.

- [ ] Implementation or reproducible experiment.
- [ ] Acceptance criteria demonstrated.
- [ ] Negative cases and regression checks as applicable.
- [ ] Implementation progress updated and learner confirmed.
