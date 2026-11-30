# Video 28 — The Twelve-Factor App

- Video URL: https://www.youtube.com/watch?v=2_fcv3-XfN4&list=PLui3EUkuMTPgZcV0QhQrOcwMPcBCcd_Q1&index=28
- Playlist position: 28 in the EventHub sequence; the creator's video title is numbered 27 (Scaling Parts 1 and 2 occupy separate positions). Title/ID rechecked against YouTube metadata and secondary course index.
- Date: 2026-11-29
- Learning status: Complete (owner explicitly requested GitHub upload).
- Implementation status: Not started.
- Source availability: The learning session used the original twelve-factor methodology and mentor-generated examples; the full recording/transcript was not independently reviewed. A secondary transcript-derived source was located during documentation, corroborating the topic; no claim of comprehensive lecture coverage. The examples and assignment below are supplementary engineering explanations, not verbatim lecture content.

## Learning objectives

- Explain why a working backend is not necessarily an operationally manageable backend.
- Explain each factor, its underlying problem, its relationship to deployment and its limitations.
- Distinguish application processes, durable state, attached services, build artifacts and deployment configuration.
- Explain independent scaling, process replacement, environment parity and operational task isolation.
- Audit an existing backend with observable evidence instead of adding infrastructure merely to satisfy a checklist.

## Concepts and internal mechanisms

The methodology grew out of experience operating hosted applications at Heroku. It defines a clean boundary between the application and its execution environment, making deployment reproducible, instances replaceable and operations easier. It is language-independent and does not require microservices, containers or Kubernetes. Our grouping of the factors into foundation, runtime, scaling/reliability and operations is a teaching aid, not part of the official specification.

### I. Codebase

Maintain a traceable version-controlled source for each application and deploy revisions of it to multiple environments. Separate manually maintained staging and production source copies drift, making defects and rollbacks difficult to reproduce. Staging and production can run different revisions of the same source. A monorepo can still satisfy the underlying traceability goal when each application has identifiable build and deployment boundaries.

### II. Dependencies

Declare and isolate application dependencies; avoid relying on globally installed libraries or unexplained system binaries. For Node/TypeScript, package.json and package-lock.json plus npm ci give a repeatable dependency installation. Pin the runtime and document required system tools as well. A container can package these consistently but is not required. A lockfile alone does not guarantee byte-identical builds, security or matching native libraries; use a clean environment to verify.

### III. Config

Deployment-dependent settings (database URL, Redis URL, object storage endpoints/credentials, port and deployment flags) belong outside source. Parse and validate configuration once at startup, fail safely for missing required values, and never log secrets. A useful test is whether the repository can be public without revealing credentials. Business rules and internal constants need not become external configuration. The original approach uses environment variables; managed secrets, mounted secrets and workload identity are modern alternatives that preserve the separation. Do not bake secrets into a build.

Illustrative example (not a proposed replacement for EventHub's existing typed configuration):
```ts
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
// Initialize the database adapter using the validated URL.
```

### IV. Backing services

Treat PostgreSQL, Redis, job queues, object storage and external email providers as resources attached via configuration and explicit interfaces. Compatible local and managed services should be interchangeable with minimal application changes. Changing from PostgreSQL to a different database model is not simply a URL change; protocols, consistency, capabilities, credentials, data migration and failure semantics matter. Local S3-compatible storage is useful for development but not identical to every managed implementation.

### V. Build, release, run

Build: resolve dependencies, compile and package a versioned artifact from a known source revision.
Release: associate an immutable build with deployment configuration and identify that release.
Run: execute the selected release without editing source or recompiling on every process start.

```mermaid
flowchart TD
  A[Git revision and lockfile] --> B[Build artifact]
  B --> C[Staging release]
  B --> D[Production release]
  E[Staging configuration] --> C
  F[Production configuration] --> D
  C --> G[Staging processes]
  D --> H[Production processes]
```

Promoting the same tested artifact reduces uncertainty. Preserve release IDs and artifact identity for rollback; reverting a binary cannot reverse incompatible schema changes, data changes or external side effects. Use compatible migration sequencing. Docker images are one possible artifact; compiled JavaScript and runtime dependencies packaged together are also valid.

### VI. Processes

Application instances should not own durable business or session state. Request-local memory, connection pools, disposable caches and temporary buffers are fine. Shared persistence is essential for correctness across replacements and horizontal scaling.

```mermaid
flowchart TD
  U[Client] --> LB[Load balancer]
  LB --> A[API A]
  LB --> B[API B]
  A --> S[Shared session store]
  B --> S
  A --> DB[(PostgreSQL)]
  B --> DB
```

A session stored only in API A cannot be read by API B. Sticky routing can mask the problem but fails when A disappears. Shared sessions or an appropriately designed token scheme remove the dependency on that process. Event inventory and confirmed bookings belong in authoritative PostgreSQL, with transaction-backed invariants, not local counters. Long-lived SSE/WebSocket connections necessarily have transient connection state; cross-instance fan-out and reconnect/snapshot reconciliation preserve application correctness.

### VII. Port binding

The service exposes its own listening port, configured externally. Native node:http can listen on a configured interface and port; a reverse proxy may terminate TLS and forward traffic but does not have to execute application business logic. Binding to 0.0.0.0 may be appropriate inside a container or private network; exposure and firewall policy still matter. A worker need not expose an HTTP port if its job is to consume a queue.

### VIII. Concurrency

Scale process types separately: HTTP API replicas for request traffic, background workers for queue processing. This is different from the previous lecture's thread/async CPU-vs-I/O distinction. Process count does not imply proportional throughput; account for database connection pools, Redis limits, queue semantics, CPU, memory and provider rate limits.

```mermaid
flowchart LR
  L[Load balancer] --> A1[API 1]
  L --> A2[API 2]
  A1 --> DB[(PostgreSQL)]
  A2 --> DB
  A1 --> Q[Job queue]
  A2 --> Q
  Q --> W1[Worker 1]
  Q --> W2[Worker 2]
```

### IX. Disposability

Processes should start quickly and be easy to replace. Initialize necessary dependencies, report readiness only when able to serve, and on SIGTERM mark unready, stop admitting work, drain active requests/jobs within a deadline, close resources in dependency order and exit. A crash or SIGKILL provides no cleanup opportunity; transactions, durable queues, recovery and idempotent effects are also necessary. Long-lived connections require a bounded shutdown policy. Reuse the graceful-shutdown work from lecture 19 rather than redesigning it.

### X. Dev/prod parity

Reduce three gaps: time between development and deployment, responsibility/knowledge between development and operations, and tools/services used in different environments. Prefer comparable runtime and database versions and meaningful integration tests against the same database engine. SQLite and PostgreSQL differ in locking, data types and transaction behavior. Development need not reproduce production scale or customer data; use synthetic fixtures and document residual differences (e.g., S3-compatible local storage versus the real service).

### XI. Logs

Emit structured events to stdout/stderr; the runtime or log collector handles routing, retention, search and aggregation. Local-only files tie diagnostics to a disposable instance. Include service/process identity, request ID, event name and useful non-sensitive context. Redact credentials and personal data; consider bounded buffering and collector failures. An OpenTelemetry exporter may coexist with the stream model. Business audit records requiring durable transactional semantics are not replaced by ordinary diagnostic logs.

Example (illustrative):
```json
{"level":"error","service":"eventhub-api","requestId":"req-781","event":"booking.failed","reason":"SOLD_OUT"}
```

A controlled sold-out outcome may warrant a lower severity depending on the existing logging contract; this is a shape example, not a prescribed severity.

### XII. Admin processes

Run migrations, backfills and authorized maintenance as controlled one-off processes using the relevant release and environment configuration. Keep them separate from ordinary web startup and execute with appropriate privileges, coordination, exit codes and logs. Starting ten API instances should not produce ten competing schema changes. Locking and migration history help coordinate runs, and old/new application versions must remain compatible during rolling deployment. Do not expose administrative scripts publicly or run destructive operations on live data for this lab.

```mermaid
flowchart TD
  R[Versioned release] --> M[One-off migration job]
  R --> A[Long-running API]
  R --> W[Long-running worker]
  M --> DB[(PostgreSQL)]
  A --> DB
  W --> Q[Queue]
```

## Production behavior and failure scenarios

- Missing environment variables, wrong credentials, unavailable dependencies: validate inputs, distinguish startup errors from transient outages, and avoid leaking credentials.
- Process crash after committing a booking but before responding: committed state remains; distinguish request retry behavior from data durability. Do not invent booking idempotency support.
- Worker crash after a side effect but before acknowledgment: retry may repeat the work; deduplicate or use an already supported idempotency mechanism in the existing mock job lab.
- Scaling API instances increases possible connection usage; cap pools against shared capacity. More replicas cannot cure an already saturated downstream service.
- A reverse proxy must stop routing to draining/unready instances. Abrupt process death still needs recovery.
- Artifact rollback may be unsafe after destructive migrations. Prefer backward-compatible changes and controlled migration execution.
- Environment parity reduces divergence but cannot guarantee behavior under real production load. The methodology is not a substitute for security, observability, resilience testing, domain invariants or disaster recovery.

## Discussion and misconceptions

The learning session covered the twelve factors, conceptual diagrams, and illustrative release/rollback, shared session and independent process scaling simulations. No additional learner questions were recorded before the upload request. Simulations were explanatory, not measured EventHub results.

- Stateless does not mean memory-free or database-free; it means no correctness-critical durable state depends on a particular application process.
- A backing service is not freely interchangeable with an incompatible implementation.
- One source does not mean every environment runs the same revision at every moment.
- Port binding does not forbid reverse proxies.
- More processes do not guarantee linear performance.
- One-off migration execution still requires safe coordination and schema compatibility.
- The twelve factors are not a deployment platform or a certification; use the principles to reason about trade-offs.

## Key takeaways and references

Separate code, deployment config and durable data; build once and identify the release; scale independent process types; make process loss routine; treat service dependencies and logs as environment-managed resources; keep development close to production; execute admin work separately.

- Original methodology (canonical definitions): https://12factor.net/
- Course video: https://www.youtube.com/watch?v=2_fcv3-XfN4
- Secondary course index (position corroboration): https://playbooklibrary.vercel.app/books/backend-from-first-principles
- Secondary transcript-derived material (not a complete source review): https://www.usetranscribe.io/yt/2_fcv3-XfN4/twelve-factor-app
- Earlier EventHub notes: [Configuration](17-configuration-management.md), [Observability](18-logging-monitoring-observability.md), [Shutdown](19-graceful-shutdown.md), [Scaling Part 2](22-backend-scaling-performance-part2.md), [Concurrency](23-concurrency-parallelism.md), [Object Storage](24-object-storage.md), [Real-Time](26-real-time-backends.md), [Testing](27-testing-code-quality.md).

## EventHub practical assignment — coding agent handoff

**Problem and learning goal:** Audit existing operational behavior against the twelve factors. This is not a new product feature. Identify evidence-backed gaps, reuse existing implementations and make only minimal justified fixes. The learning session did not inspect the full codebase or execute any experiments; current compliance is unknown.

**Prerequisites:** Read AGENTS.md, PROGRESS.md, LEARNING_ROADMAP.md, PROJECT_SPEC.md and the existing code/tests. Lecture 27 implementation is not started in the tracker at handoff; preserve milestone order and obtain owner approval before implementing this assignment. Use existing Node/TypeScript, PostgreSQL, Redis/BullMQ, S3-compatible storage and local tooling. Check actual scripts and configuration keys instead of inventing commands.

### In scope and acceptance criteria

Record a twelve-row audit matrix: factor, status (demonstrated / partial / gap / not tested), code/config references, reproducible command or observation, risk, and minimum proposed fix. Do not report a pass on inspection alone when the criterion requires a runtime test.

| Factor | Observable acceptance / evidence |
| --- | --- |
| Codebase | Identify source revision for the tested build; document the mapping to deployments. |
| Dependencies | Clean dependency installation from the existing manifest/lockfile; identify runtime and system dependencies; record version and actual results. |
| Config | Run the same build using two isolated local test configurations; change port and backing-service endpoints without rebuilding; invalid/missing required settings fail safely. |
| Backing services | Trace configuration and adapters for existing PostgreSQL, Redis/queue and object storage; demonstrate compatible endpoint switching where feasible and document residual service differences. |
| Build, release, run | Build once with existing tooling (or propose minimal packaging if absent); record checksum/identity and show two runs use that same artifact; no source editing or compilation at startup. |
| Processes | Create a synthetic booking, restart or replace API, verify it persists and authorized reads work across instances; verify inventory correctness and shared session behavior. |
| Port binding | Start API at configurable distinct ports with expected health/readiness; duplicate-port failure is controlled. |
| Concurrency | Vary API and worker counts independently using existing local tooling; observe successful requests and queue progress; document pool/resource limits and no linear scaling claims. |
| Disposability | Exercise SIGTERM during existing work, verify bounded drain/cleanup and restart; simulate abrupt worker loss with existing mock jobs and verify recovery/deduplication where supported. |
| Dev/prod parity | Compare declared local/staging/target production runtime and service versions; use matching integration engines where possible; mark production characteristics unknown if no deployment exists. |
| Logs | Confirm structured logs reach stdout/stderr, can be distinguished across processes, correlate requests/jobs where supported and contain no credentials; use local capture rather than installing a new log platform. |
| Admin processes | Inspect and run existing migration entry point as a separate controlled process against disposable DB; verify exit status and repeated-run or lock behavior; avoid concurrent uncontrolled schema changes during API startup. |

### Suggested incremental exercise

1. Capture baseline source revision, configuration contract, build/run entry points, and existing test results. Create an audit matrix with known unknowns.
2. Prepare two isolated disposable test environments with separate database/cache/queue/storage namespaces or instances and distinct ports. Never use production credentials or real customer data. Migrate and seed each using the existing tooling.
3. Produce one artifact, record its identity, then run it under both sets of settings. Verify correct environment isolation (a booking in one environment must not appear in the other), safe invalid-config behavior, and equivalent API contracts.
4. Within one environment, run multiple API instances against shared backing services. Create a booking, stop/replace an instance and query through another. Verify committed data and prior no-oversell invariant. Exercise existing session and cover/read behavior if available.
5. Independently change worker counts; run a synthetic job, simulate graceful and abrupt shutdown, verify the existing retry/recovery and deduplication guarantees rather than asserting exactly-once execution. If the current mock workflow cannot demonstrate a criterion, record the gap.
6. Inspect stdout/stderr and administrative migration execution. Run existing typecheck and regression tests, including earlier concurrency, authorization, queue, object storage and SSE checks as applicable.
7. Rank findings by correctness/security/reliability impact; propose the smallest changes with rationale. Record actual commands, versions, expected vs observed behavior and limitations. Stop and request approval for any substantial architecture or dependency change.

### Failure cases and edge cases

Invalid config, occupied port, unavailable backing service, process replacement, forced termination without cleanup, duplicate delivery, stale cache, SSE reconnect, pool exhaustion risk, log redaction, migration retry/concurrency and isolation between test environments. Test only in disposable environments. Preserve the API contract and existing correctness guarantees; if a previously missing invariant is discovered, distinguish it from a regression and propose a scoped fix.

### Deliberately deferred

No Kubernetes, microservices migration, real cloud deployment, paid services, real email/payments, new telemetry platform or frontend. No OpenAPI or webhook implementation from future lectures. Do not claim production certification, zero downtime, exact-once delivery or performance improvements without appropriate evidence. No full deployment pipeline redesign unless approved.

## Learning completion (ChatGPT)

- [x] Owner explicitly requested upload of the learning session.
- [x] Conceptual notes, source limitations, discussion and assignment documented.
- [x] Learning progress updated independently in docs/PROGRESS.md in the documentation commit.

## Implementation evidence (coding agent; initially pending)

No implementation changes, tests or benchmark runs were performed by the learning mentor. Append actual environment, commands, results, negative cases, regression checks, decisions and evidence links here.

- [ ] Audit and reproducible experiments.
- [ ] Acceptance criteria demonstrated or explicit gaps documented.
- [ ] Negative cases and regression checks.
- [x] Implementation progress updated and owner confirmed (2026-11-30).

### Implementation evidence (coding agent, 2026-11-30)

Environment: Linux, host Node v24.22.1 / npm 11.19.1, Docker 29.10.0, PostgreSQL 17.11, Redis 7.4.12, local compose services, base commit `9e0b533`, branch `feat/lecture-28-twelve-factor-audit`. Disposable databases `audit_a`/`audit_b`, Redis logical dbs 3/4, buckets `audit-a`/`audit-b`; synthetic data only; all removed afterwards. Reproduce: `bash experiments/twelve-factor-audit.sh envs` (then `cleanup`); the multi-instance, worker and log checks used `scale/replicas.sh`, `npm run jobs:worker|jobs:enqueue` and `LOG_REQUESTS=1` as shown in the commands below. Container image: `docker build -t eventhub-api:audit-host backend` (id `sha256:7b0dd4c1…`, Node v24.22.3 inside).

#### Audit matrix

| # | Factor | Status | Evidence | Risk / minimum fix |
| --- | --- | --- | --- | --- |
| I | Codebase | Demonstrated | One repository; tested build = `9e0b533` + this branch; envs A/B ran the same image. | Revision is not stamped into the image; add a build arg if releases are tracked. |
| II | Dependencies | Partial | `npm ci --ignore-scripts` from lockfile in a clean copy: 0 vulnerabilities; `tsc --noEmit` clean. | No `engines`/`.nvmrc`: host 24.22.1 vs container 24.22.3. Propose pinning. |
| III | Config | Demonstrated | Same image under two env sets (ports 18081/18082, separate DB/Redis/queue prefix/bucket); no rebuild. Missing `DATABASE_URL`, `PORT=abc`, `mysql://` URL all exit 1 naming the key, never the value. | None found. |
| IV | Backing services | Partial | PostgreSQL, Redis, queue Redis and S3 are all URL/env driven; env isolation verified (`/events` differs per env). Redis unreachable: API still ready (200), cache is optional. | Residual difference: RustFS vs a real S3; endpoint-switching to a second service type was not tested. |
| V | Build, release, run | Gap | Image id identical for both containers. But there is no compile step: `tsx` transpiles at start-up. | Proposed (not implemented): compile to `dist/`, run `node dist/server.js`. Needs approval. |
| VI | Processes | Partial | Login on API1, `/auth/me` on API2 OK (sessions in PostgreSQL). Booking on API1; API1 `kill -9` and replaced; data persisted. 10 concurrent bookings over both APIs: 4×201, 6×409, `seats=0`, 5 bookings for 5 seats. Gap: `/me/tickets` uses `InMemoryTicketRepository` ([server.ts:77](../../backend/src/server.ts)) and returned `[]` after the booking. | Legacy ticket lab route is per-process; real bookings are in PostgreSQL. Propose removing or migrating it. |
| VII | Port binding | Fixed (was gap) | Before: bridge + `-p` gave `000`; `--network host` gave 200. After `HOST=0.0.0.0` in the image: `/health/live` 200 via `-p`. Occupied port before: unhandled `'error'` stack trace; after: one line, exit 1. | See ADR-026. |
| VIII | Concurrency | Demonstrated (one run) | 8 jobs (`slow:1000`): 1 worker 8.6 s, 2 workers 4.9 s, enqueue time included; API replicas scaled separately. No linear-scaling claim; pool per process is `DB_POOL_MAX` (default 10). | Total connections = processes × pool; cap against Postgres limits. |
| IX | Disposability | Demonstrated | API SIGTERM: all shutdown steps logged, exit 0, 3 ms. Worker `crash-after-send` (exit 137) then a second worker completed the job; `mock_provider_sent` stayed at 1 row. Lecture 19 tests (`shutdown.test.ts`) passed in the regression run. | Idempotency relies on the mock provider's key; real providers need the same. |
| X | Dev/prod parity | Partial | Same engines locally (PostgreSQL 17.11, Redis 7.4, S3-compatible). Production is unknown: no deployment exists. | Document versions; RustFS is not S3. |
| XI | Logs | Demonstrated | JSON on stdout, nothing on stderr; `service`, `requestId` (honours `x-request-id`), `traceId`, `userId`; password and connection string absent (0 matches). | Start-up banner is plain text, not JSON (minor). |
| XII | Admin processes | Demonstrated | `npm run migrate` twice: applied, then "up to date", exit 0. Three concurrent runners on an empty DB: all exit 0, 10 migration rows, no duplicates (advisory lock). | Migrations are forward-only; rollback of an artifact does not undo schema. |

#### Changes made (scoped to the findings)
- `HOST` setting (default `127.0.0.1`, IP only) in `src/config.ts`; `src/server.ts` listens on it; `Dockerfile` sets `HOST=0.0.0.0`; `.env.example` documents it.
- Occupied port: `server.once("error")` logs `cannot listen on HOST:PORT: CODE` and exits 1.
- Tests added in `test/config.test.ts`: `HOST` default/accept/reject, and occupied-port exit. Decision: [ADR-026](../decisions/026-twelve-factor-audit.md) (proposed).

#### Regression and limitations
- First full `npm test` after the changes: 431/432, the one failure being `provider slower than the processing timeout is a transient failure, not a hang` (jobs). Re-run alone with the changes: 17/17 twice. With the source changes stashed, the same file failed that test once (16/17), so it is a pre-existing flaky timing test, not caused by this work (already noted in the lecture 18 evidence).
- Second full run: `npm test` 432/432, 0 failed; `npm run typecheck` clean.
- Not tested: real reverse proxy or orchestrator, zero-downtime rollout, SIGTERM during a long in-flight HTTP request outside the lecture 19 tests, a real S3 or email provider, any production environment. Simulations are single runs on one machine, not benchmarks.
