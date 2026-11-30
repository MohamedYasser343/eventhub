# Video 31 — DevOps for backend engineers

- Video URL: https://www.youtube.com/watch?v=_E8X5RIJfQ4
- Playlist position: 31 (course video title numbered 30; position 30 is Webhooks). The owner corrected the initial session numbering; a secondary course index corroborates the distinction.
- Date: 2026-11-30
- Learning status: Complete (explicit GitHub upload request).
- Implementation status: Not started.
- Source availability: The teaching session used the published outline and independent engineering explanations; the full recording/transcript was not independently reviewed. The title and video ID were rechecked for documentation. The material below is a learning-session synthesis, not a verbatim transcript.

## Learning objectives
Explain the journey from source code to a running service, repeatable integration and release gates, OS-level container isolation, image distribution, desired-state orchestration, safe deployment and database evolution, infrastructure management, operational reliability, incident response and software supply-chain risks. Choose infrastructure in proportion to actual requirements.

## Concepts and internal mechanisms

### DevOps and delivery performance
Development needs fast changes; operations needs stable services. DevOps combines shared responsibility, automation and feedback rather than treating release as a manual handoff. The cycle is plan, code, build, test, deploy, operate, monitor and learn. DORA metrics discussed: deployment frequency, change lead time, change failure rate and failed deployment recovery time; deployment rework rate is a supplementary fifth metric. Metrics are team/system signals, not individual productivity scores. High frequency alone is not success if reliability degrades.

```mermaid
flowchart LR
 A[Commit / PR] --> B[CI: lint, typecheck, tests]
 B --> C[Build immutable artifact]
 C --> D[Registry]
 D --> E[Staging + smoke tests]
 E --> F[Production approval and deploy]
 F --> G[Monitor and feedback]
 G --> A
```

### Version control and CI/CD
Trunk-based development favors small short-lived branches and frequent integration; GitFlow uses longer-lived development/release/hotfix branches, with additional coordination cost. Feature flags separate deployment from feature exposure. CI integrates changes frequently and automatically verifies them; required checks can block unsafe merges. Continuous delivery keeps a tested release ready for on-demand production deployment; continuous deployment automatically releases eligible changes. Separate build and deployment privileges, protect main, and avoid long-lived cloud keys when short-lived identity federation (OIDC) is available. Do not expose secrets to untrusted PR jobs.

### Containers from first principles
A VM has a guest kernel running on virtualized hardware; Linux containers are processes using the host kernel. Namespaces isolate views of resources (PID, mounts, networking); cgroups account for and limit CPU and memory. Capabilities, seccomp and least privilege strengthen isolation. Containers are not equivalent to VMs as a security boundary.

An image is a packaged filesystem/configuration; a container is a running instance with a writable layer over read-only image layers. Persistent data belongs in durable volumes or backing services, not the writable layer. Dockerfile instruction order matters: copy dependency manifests and install locked dependencies before copying changing source to improve cache reuse. Use a minimal multi-stage build, non-root runtime, pinned inputs and a .dockerignore as appropriate. Registry stores/distributes images; runtime (e.g. containerd/runc) runs them. OCI standards support interoperability. Build once, promote the exact tested digest; tags may be mutable. Inject environment-specific configuration at runtime.

### Deployment on one server vs orchestration
A VPS can run a reverse proxy (TLS), an API, worker and backing services with systemd or Docker Compose. Kamal is another deployment automation option. A process restart policy handles process exits, not total host loss, and a health status alone does not automatically cause Compose to restart a running unhealthy process.

Kubernetes manages workloads across nodes. Control plane includes API server, scheduler, controllers and etcd; kubelet and runtime operate pods on workers. Declarative desired state is repeatedly reconciled against actual state. A deployment requesting three replicas can replace a failed pod, assuming sufficient capacity and functioning infrastructure. It cannot infer business correctness. Kubernetes adds networking, storage, security and operational complexity; avoid it for this initial lab.

```mermaid
flowchart TD
 D[Desired state: 3 replicas] --> C[Controller reconciliation]
 A[Actual state: 2 replicas] --> C
 C --> S[Schedule replacement]
 S --> P[Actual state: 3 replicas]
 P --> C
```

### Safe release strategies and database changes
| Strategy | Mechanism | Trade-off |
| --- | --- | --- |
| Rolling | Replace instances incrementally | Efficient capacity; mixed versions must be compatible; rollout/rollback takes time. |
| Blue-green | Prepare a parallel environment then switch traffic | Fast traffic reversal; extra capacity; shared data still requires compatibility. |
| Canary | Expose a limited portion of traffic, observe, expand or abort | Limits blast radius; needs representative signals, routing and release criteria. |

Readiness controls eligibility for traffic, liveness indicates process health, and graceful shutdown drains work before termination. Smoke tests and business metrics complement probes. Rollback of a binary is not rollback of external effects or schema/data.

Expand-and-contract migration example: add full_name while preserving name; deploy compatible dual-write/transition code; backfill and validate; switch reads; remove old column only when all old consumers and rollback paths no longer need it. Run migrations once under controlled coordination; consider locks, duration, backups and recovery. Test mixed versions and prefer forward-compatible changes.

### GitOps and infrastructure as code
GitOps stores declarative, versioned desired state in Git; a controller such as Argo CD observes actual state and reconciles changes when sync policy permits. This provides reviewability and drift detection, not an automatic guarantee of safe rollback. CI creates artifacts; GitOps can handle deployment reconciliation.

IaC defines infrastructure reproducibly. Terraform compares configuration, tracked state and provider resources to plan changes, then applies approved changes. State maps definitions to real objects, may contain secrets and needs access control, encryption and appropriate locking. Manual changes can create drift. IaC is not equivalent to GitOps: a Terraform plan/apply workflow is not necessarily a continuous reconciliation loop.

### Reliability and incident management
SLI is a measured service indicator; SLO its objective; SLA a contractual commitment. Example: successful eligible booking requests over total eligible requests. A 99.9% time-based availability objective over 30 days allows 43.2 minutes of unavailability; request-based budgets use eligible request counts instead. Error budgets balance feature delivery with reliability investment. Choose objectives based on user needs and measured behavior.

Incident lifecycle: detect, triage impact, mitigate, investigate root cause, permanently fix, test and conduct a blameless postmortem. Restore service first when safe; mitigation (disable a flag or revert) is distinct from permanent repair. Postmortems should assign preventive actions and improve system safeguards rather than blame individuals.

### Software supply chain
Source code, dependency packages, CI actions, build tools, base images and artifacts all contribute risk. The XZ backdoor was discussed as a reminder that upstream trust matters. Use locked versions, pinned action revisions and image digests, vulnerability scanning (e.g. Trivy), SBOMs, artifact provenance/signatures, least privilege and protected release environments. Scans do not prove absence of compromise; patch and review dependencies continuously.

## Production behavior and failure scenarios
- Single-server failure remains a single point of failure even with multiple containers.
- Readiness failures must prevent traffic; configure deployment automation to fail/rollback explicitly. Compose health checks alone do not implement automatic traffic switching or rollback.
- Mixed-version API/worker and database schema compatibility matter during rollout; job payload changes require compatible consumers.
- Secrets must never appear in Git, image layers, logs or test fixtures; staging and production must have isolated credentials/data.
- Retrying deployment/migration and restarting a worker must preserve booking/notification invariants. Rollback cannot undo payments or messages already sent.
- Monitor request errors, latency, booking success, inventory invariants, duplicate effects and worker lag, not just process uptime.

## Discussion and misconceptions
The owner corrected lecture numbering: Webhooks is playlist position 30; this DevOps session is position 31. No additional conceptual learner answers were recorded.

Unanswered design question posed during the session: three healthy instances, passing CI and rolling deployment, but customers are charged twice. Kubernetes may observe healthy processes while business behavior is wrong; probes cannot prove payment correctness; a rollback stops further bad behavior if compatible but does not reverse previous charges. Business-invariant tests, mock idempotency checks, canary metrics and a reconciliation/compensation process reduce risk. This is a conceptual scenario only; EventHub uses simulated payments.

## Key takeaways and references
- Choose the simplest operational platform that meets the actual requirements.
- Build once, deploy the tested digest; isolate configuration and persistent state.
- Automate verification and release gates, then observe real user outcomes.
- Design for mixed versions, graceful termination, migration safety and recovery.
- Lecture: https://www.youtube.com/watch?v=_E8X5RIJfQ4
- Secondary playlist index: https://playbooklibrary.vercel.app/books/backend-from-first-principles
- DORA metrics: https://dora.dev/guides/dora-metrics-four-keys/
- Docker: https://docs.docker.com/
- Kubernetes: https://kubernetes.io/docs/concepts/
- Terraform: https://developer.hashicorp.com/terraform
- Google SRE: https://sre.google/sre-book/service-level-objectives/
- OpenGitOps principles: https://opengitops.dev/

## EventHub practical assignment — coding agent handoff
**Problem and goal:** Turn the existing TypeScript/native HTTP backend and independent BullMQ worker into a reproducible, test-gated delivery system; understand artifact promotion, safe releases and failure recovery. Inspect current scripts, Docker setup, migrations, existing PostgreSQL/Redis/RustFS, readiness/liveness, observability and shutdown first. Reuse existing infrastructure and tests. Learning ahead does not authorize skipping earlier implementation milestones; reconcile pending lectures 29/30 with owner before advancing.

**In scope:** Local deployment lab first; no paid infrastructure or live production release without owner approval. Simulate isolated staging and production-like environments. Use the same tested versioned artifact/digest for both, with runtime config, separate data/credentials and independent API/worker processes as applicable. Add or reuse CI (GitHub Actions) for PR checks, reproducible builds, image scanning and controlled artifact publication; require approval for any actual production release. Use a simple documented Compose-based deployment procedure, migration step, smoke tests, readiness gate and explicit rollback mechanism. Preserve persistent PostgreSQL and object data; distinguish durable queue state from disposable cache. Reuse graceful shutdown and telemetry. No real payment processing.

```mermaid
flowchart TD
 G[GitHub PR] --> CI[Checks: lint/typecheck/tests/build/scan]
 CI --> I[Versioned image / digest]
 I --> S[Isolated staging]
 S --> T[Migration + readiness + smoke tests]
 T --> A{Approval}
 A --> P[Production-like Compose lab]
 P --> M[Metrics and logs]
 M --> R[Stop rollout or restore compatible digest]
```

### Acceptance criteria
- [ ] CI automatically verifies PR changes; required checks prevent merging a failing test (or document permission limitations).
- [ ] Reproducible backend image is versioned and scanned with recorded results; API/worker runtime commands are explicit.
- [ ] Staging and production-like deployment use the same tested artifact digest, not independent rebuilds.
- [ ] Secrets remain outside source and image layers, with safe sample configuration.
- [ ] Migrations run in a controlled one-off step with documented backward compatibility and failure behavior.
- [ ] Existing liveness/readiness, graceful shutdown and smoke tests are exercised.
- [ ] Release approval and explicit health-gated abort/rollback are demonstrated locally; no actual production changes without approval.
- [ ] Previous compatible application digest can be restored; data survives container replacement.
- [ ] Prior authorization, booking capacity/no-oversell and worker behavior regressions pass.
- [ ] Deployment/rollback runbook documents commands, observations, limitations and recovery steps.

### Experiments and expected outcomes
| Experiment | Expected outcome |
| --- | --- |
| Introduce a failing test | CI fails; required checks reject merge if configured. |
| Kill API process/container | Restart policy recovers eligible process; measure recovery, not host HA. |
| Deploy a deliberately unhealthy version | Readiness/smoke gate fails; stop rollout or explicitly restore prior compatible digest. |
| Replace API container | Existing bookings and cover data survive via backing services. |
| Restore previous digest | Compatible code resumes; migration/data compatibility is verified rather than assumed. |
| Send SIGTERM during active request/job | Existing bounded graceful shutdown allows completion or safe retry. |
| Simulate duplicate booking/payment effect | Invariants and mock idempotency detect or prevent duplicate effects; no real charges. |

**Edge cases:** Missing configuration, unavailable database/Redis/object storage, migration failure, overlapping release attempts, incompatible job payloads, health check false positives, stuck connections, image registry outage, disk exhaustion, credential exposure and rollback after incompatible schema change. Record actual commands and outcomes; do not fabricate evidence.

**Deferred:** Kubernetes, Argo CD, Terraform, multi-region infrastructure, live production deployment, paid services, full blue-green/canary traffic infrastructure, real payment processing and frontend. Optional separate local experiments require owner approval.

## Learning completion (ChatGPT)
- [x] Explicit owner upload request authorizes documentation.
- [x] Conceptual notes, discussion and assignment documented.
- [x] Learning status updated independently in docs/PROGRESS.md.

## Implementation evidence (coding agent; initially pending)
No implementation or tests were executed in this documentation session.
- [ ] Implementation or reproducible experiment.
- [ ] Acceptance criteria demonstrated.
- [ ] Negative cases and regression checks.
- [ ] Implementation progress updated and learner confirmed.
