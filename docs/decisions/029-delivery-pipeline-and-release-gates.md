# ADR-029: Delivery pipeline, immutable image promotion and health-gated local releases

Status: Accepted (owner approved 2026-12-03)
Date: 2026-12-03
Related lecture: [31 — DevOps for backend engineers](../lectures/31-devops.md)

## Context
Before this lecture, the only CI workflow (lecture 29) checked the OpenAPI spec and typecheck; the 467 tests ran only on a developer machine. The Dockerfile (lecture 22) ran TypeScript through `tsx` with **all** dev dependencies (redocly, prism, typescript) in the runtime image. There was no release procedure, no environment separation and no rollback. Lecture 31 asks for reproducible, test-gated delivery: the same tested artifact in staging and production-like environments, a controlled migration step, readiness and smoke gates, and an explicit rollback, all local and free.

## Options
- **Runtime:** keep `tsx` at runtime; use Node's native type stripping (rejected: the code uses parameter properties, which are not erasable syntax); or **compile with tsc** (`rewriteRelativeImportExtensions`) and ship only JS and production dependencies.
- **Registry:** a loopback `registry:2` only, or **GHCR from CI** (the owner chose GHCR). The local registry is still used for throwaway fault-injection images that must never be published.
- **Orchestration:** Kubernetes, Kamal, or **Compose plus a small script**. Kubernetes, Argo CD and Terraform are deferred by the lecture note.
- **Environment isolation:** separate databases in the shared dev PostgreSQL, or **separate Compose projects** with their own backing services, volumes, subnet and credentials.

## Decision
- **Image:** multi-stage Dockerfile. A tsc build stage, then a runtime stage with `npm ci --omit=dev --ignore-scripts`, compiled `dist/` and migrations. npm, yarn and corepack are removed from the runtime, and `apk upgrade` applies Alpine fixes; both changes came from the first CI scan. It runs as non-root `node`, the base image is pinned by digest, and an OCI revision label is set. The default command is the API; workers, `migrate` and `storage-init` are explicit command overrides. The lecture 22 replica compose still builds the same Dockerfile.
- **CI (`ci.yml`):** `test` runs typecheck, build and the full suite against service containers (PostgreSQL, cache Redis, queue Redis, RustFS) with synthetic CI-only credentials. `image` (needs `test`) builds once, runs a Trivy scan that fails on fixable HIGH/CRITICAL, saves a CycloneDX SBOM, and publishes `sha-<commit>` to GHCR **only on push events**. Pull requests never publish. Fork PRs get a read-only token; same-repo PRs still get `packages: write` in the `image` job, but the publish step is skipped for them. Every action and tool image is pinned by commit SHA or digest. The default token is `contents: read`, and only the `image` job has `packages: write`. The lecture 29 workflow's actions were re-pinned to SHAs for the same reason.
- **Release (`deploy/deploy.sh`):**
  - Only digest references are accepted.
  - A release pulls the image first: no image means no change.
  - Backing services must be healthy before anything else.
  - Migrations run as a one-off container (already advisory-locked, checksummed, one transaction per file).
  - The app is replaced with `up --wait` (readiness healthcheck), then smoke-tested.
  - Any gate failure after replacement restores the previous digest.
  - Production-like accepts only a digest that passed staging, with `APPROVE=<digest>`.
  - A `flock` per environment refuses overlapping releases.
- **Environments:** one `deploy/compose.yml`, two Compose projects (`eventhub-staging`, `eventhub-prodlike`). Each has a fixed subnet (this host's Docker address pools are exhausted), its own volumes and random secrets generated into git-ignored env files, and only the API on a loopback port.
- **Schema compatibility rule:** migrations are forward-only and must keep the previous digest working (expand/contract), because rollback restores code, not schema or external effects.

## Trade-offs and consequences
- One API container per environment: each replacement produced about 2.5 s of 503/refused requests in the lab. Zero-downtime needs at least two replicas behind the lecture 22 proxy, which is deferred.
- One host is a single point of failure. A restart policy covers a process exit, not a host loss. A container stopped with `docker kill` is treated as a manual stop and is not restarted.
- Compose health status gates releases but does not move traffic. An unhealthy running container keeps its port until replaced.
- The approval is a typed digest on a single-operator machine, not an identity-backed review. GitHub Environments with required reviewers are the hosted equivalent if a real deployment target is ever approved.
- Required status checks are documented, not applied, at the owner's choice (they change repository settings).
- Publishing from pushes to `feat/**` branches means unmerged candidates reach GHCR. This is acceptable because pushing needs write access and production-like promotion still needs a staging pass plus approval.
- `apk upgrade` makes rebuilds non-deterministic (two builds at different times differ). Staging and prod-like are identical because one digest is promoted, not because rebuilds reproduce it.
- CI exposed a real inbox race (microsecond `DEFAULT now()` vs millisecond clock); fixed with `now + 1 ms` and a deterministic test.
- Compiling changes how the production image runs (`node dist/...` instead of `tsx src/...`), while tests still run the sources through tsx. The smoke test and the lab runs of the compiled image cover that gap.

## Evidence
See [lecture 31 implementation evidence](../lectures/31-devops.md#implementation-evidence-coding-agent-2026-12-03) and the [runbook](../runbooks/deploy.md).
