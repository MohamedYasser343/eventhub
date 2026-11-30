# Video 27 — Testing for Backend Engineers (Mocks, TDD and Coverage)

- Video: https://www.youtube.com/watch?v=HgVrfHX92y4
- Course: Backend from First Principles — Sriniously.
- Playlist position: 27; course/video number: 26 (as identified in the learning session).
- Date: 2026-11-29.
- Learning status: Complete (owner explicitly requested GitHub upload).
- Implementation status: Not started for this milestone.
- Source availability: the learning session used published video headings and partial transcript-derived material, not the complete recording or transcript. This note documents the actual teaching discussion; the complete source was not independently reverified at documentation time. EventHub examples, implementation suggestions and diagrams are supplementary explanations, not verbatim lecture claims.

## Learning objectives

Explain why automated tests reduce regression risk, distinguish test scopes and doubles, design deterministic and testable code, use TDD to drive behavior, interpret coverage and mutation results correctly, and use static quality checks without mistaking metrics for correctness.

## 1. What testing actually does

A test executes a behavior under controlled conditions and compares observations with an independently specified expectation. An automated runner discovers tests, executes them and reports failures. Regression means previously working behavior breaks after a change, e.g. discounts accidentally allowing bookings beyond capacity.

Use Arrange–Act–Assert: construct inputs and dependencies, invoke the subject, then check the result or externally observable effects.

```ts
import { test } from "node:test";
import assert from "node:assert/strict";

function calculateTotal(price: number, quantity: number) {
  return price * quantity;
}

test("calculates the ticket total", () => {
  const price = 100;
  const quantity = 2; // Arrange
  const result = calculateTotal(price, quantity); // Act
  assert.equal(result, 200); // Assert
});
```

The example is simplified; production amounts should use integer minor units and explicit currency. Tests give evidence about covered scenarios, not proof of an absence of bugs.

```mermaid
flowchart LR
  A[Arrange inputs and dependencies] --> B[Act: execute behavior]
  B --> C[Assert expected outcome]
  C --> D{Match?}
  D -->|Yes| E[Pass]
  D -->|No| F[Fail and investigate]
```

## 2. Unit, integration and end-to-end testing

| Scope | Example | Strength | Limitation |
| --- | --- | --- | --- |
| Unit | Pure quantity or pricing rules | Fast, isolated failure diagnosis | Cannot prove real SQL or HTTP interactions |
| Integration | Booking repository and real PostgreSQL | Tests actual constraints, transactions, locking and rollback | More setup, slower, isolation required |
| End-to-end (E2E) | Authenticate, discover event, book via HTTP, verify durable result | Confidence in connected application behavior | Costly setup and broader failure diagnosis |

A backend E2E test can use HTTP without a browser. The testing pyramid suggests many cheap tests and fewer expensive broad tests, not a fixed ratio. Database-heavy backends benefit from substantial integration coverage. A test's label is less important than what boundary it actually exercises.

```mermaid
flowchart TD
  U[Unit: business rule] --> I[Integration: service/repository and PostgreSQL]
  I --> E[E2E: HTTP API and real application components]
```

## 3. Test doubles and dependency boundaries

A test double substitutes a collaborator so the subject can be tested without calling expensive, nondeterministic or dangerous external services. Payment and email examples are synthetic, not implemented payment capabilities.

| Double | Purpose | Example |
| --- | --- | --- |
| Dummy | Unused placeholder needed by a signature | Logger never used in the exercised branch |
| Stub | Predefined response | Payment returns success or timeout |
| Spy | Records interactions | Track email calls and arguments |
| Mock | Verifies expected interactions | Assert a payment request has the correct amount |
| Fake | Simplified working implementation | In-memory repository with save/find behavior |

Modern libraries often use one mechanism for stubs, spies and mocks; the distinction is conceptual. For example, an injected collaborator can return a predefined response and record calls. Assert call counts only when they express a meaningful contract, not incidental implementation details.

```ts
const paymentStub = {
  charge: async (_amount: number) => ({ success: true })
};

const payments: number[] = [];
const paymentSpy = {
  charge: async (amount: number) => {
    payments.push(amount);
    return { success: true };
  }
};
// Inject into a hypothetical booking service and assert payments
// after exercising the behavior.
```

A fake Map repository has real state but does not reproduce PostgreSQL isolation, constraints or locking. Over-mocking can make a broken real system appear healthy. Substitute the dependency you need to control, not the behavior being verified. Prefer real integration tests for important database contracts and controlled doubles for external failure cases.

## 4. Dependency injection and functional core / imperative shell

A service that constructs its own database or external client is tightly coupled and difficult to isolate. Constructor or function injection lets the composition root supply a real adapter in production and a controlled adapter in tests. An interface describes the contract without requiring a DI framework.

```mermaid
flowchart LR
  P[Production composition] --> R[Real repository]
  T[Test composition] --> F[Fake repository]
  R --> S[Same service]
  F --> S
  S --> C[Pure business decisions]
```

A functional core makes business decisions using explicit inputs, while an imperative shell handles HTTP, clock, database writes, network calls and other side effects.

```ts
function canBook(available: number, requested: number): boolean {
  return Number.isInteger(requested)
    && requested > 0 && requested <= available;
}
```

This illustrative predicate assumes valid inventory and does not authorize a booking by itself. Concurrent requests may read identical stock and both pass; the actual update must preserve the database invariant atomically. Avoid adding abstractions solely to satisfy a test.

## 5. Real infrastructure and deterministic tests

### Database
SQLite is not an equivalent substitute for PostgreSQL's SQL dialect, constraints and locking. Testcontainers can provision a disposable real PostgreSQL instance, migrate it, execute tests, and tear it down. It improves reproducibility and isolation but adds container runtime requirements and startup/resource costs. Existing dedicated Docker Compose test services are also a valid approach if isolated and reproducible; Testcontainers is an optional comparison, not a mandated migration.

```mermaid
flowchart TD
  A[Start suite] --> B[Provision isolated test services]
  B --> C[Run migrations and seed synthetic fixtures]
  C --> D[Execute tests and assert durable outcomes]
  D --> E[Reset data and close clients]
  E --> F[Destroy disposable services if provisioned]
```

### Time and network
Wall-clock-dependent tests may pass today and fail tomorrow without a code change. Inject a clock or explicit time input; test just before, exactly at and after a deadline.

```ts
function isExpired(deadline: Date, now: Date) {
  return now.getTime() >= deadline.getTime();
}
```

Simulate network timeout, unavailable service, rate limit, malformed response and success with a controlled dependency or local HTTP server. Keep any real-provider contract check separate, safe and opt-in. Never use real customer data, credentials, payment or email side effects. Control randomness when relevant; test observable behavior rather than arbitrary delays.

## 6. Test-driven development (TDD)

Red–Green–Refactor is a development loop, not merely writing tests before shipping.

```mermaid
flowchart LR
  R[Red: failing test for desired behavior] --> G[Green: minimal correct implementation]
  G --> F[Refactor: improve design without changing behavior]
  F --> R
```

Example: specify rejection of a request for six seats when five remain. Confirm the test fails for the intended missing behavior, not a broken fixture or syntax error. Implement the smallest correct change for the specified cases, then add zero, negative, fractional and exact-capacity boundary cases incrementally. Refactor with the suite green.

For an existing defect, reproduce it, write a failing regression test, make the minimal fix, rerun targeted and full tests, and validate in staging when appropriate. Preserve evidence of the red and green runs. Never weaken assertions just to make the build pass. If no actual bug is found, demonstrate the loop through a deliberately injected temporary fault; do not fabricate a production defect.

This is especially useful for AI-assisted development: the agent must provide reproducible evidence of failure and repair, not just claim success. Human review still evaluates requirements, tests and risk.

## 7. Flaky tests and failure diagnosis

A flaky test passes or fails across runs without intentional changes to the tested code. Potential causes: shared data, nondeterministic scheduling, real time/network, unordered assumptions, fixed sleeps, leaked sockets/processes and incorrect cleanup. A failure can also reveal a real race; do not automatically dismiss it as a test problem.

Prefer isolated fixtures, injected clocks, explicit readiness signals, bounded condition-based waits, deterministic synchronization when appropriate and teardown in finally/hooks. Retrying until green hides uncertainty rather than repairing it. Capture repeat runs, failure logs and the suspected cause; distinguish verified causes from hypotheses.

## 8. Code coverage and mutation testing

Coverage reports execution, not correctness. Line/statement coverage counts executed code; branch coverage checks alternative outcomes; function coverage counts called functions. A test with no assertion can execute every line yet fail to detect wrong output. High coverage is not a quality guarantee; use it to find missing critical scenarios, not to justify arbitrary percentages.

Mutation testing temporarily changes implementation (e.g. replaces <= with <), then reruns tests. A killed mutant causes a meaningful test failure; a surviving mutant may reveal a missing assertion or boundary case, or an equivalent/unreachable mutation. Report these limitations. Mutation testing is expensive; focus on critical rules, not the entire application initially.

| Input (available, requested) | Expected | Original <= | Mutant < |
| --- | --- | --- | --- |
| (5, 3) | true | true | true |
| (5, 6) | false | false | false |
| (5, 5) | true | true | false |

The first two tests alone cannot distinguish the mutant; the exact-capacity assertion kills it. This is an illustrative truth table, not measured EventHub test evidence. Stryker is an optional automated tool; a controlled manual mutation also demonstrates the principle. Restore every temporary change and rerun the original suite.

## 9. Code quality metrics and static tools

Cyclomatic complexity measures linearly independent control-flow paths (for one connected function, decisions + 1 in the simple binary-decision case, or E − N + 2 for a connected control-flow graph). It is not the total number of possible execution paths and does not prove how many tests are sufficient. Cognitive complexity estimates how difficult control flow is to understand, including nesting. Guard clauses can reduce nesting even if cyclomatic complexity is unchanged.

| Tool | What it checks |
| --- | --- |
| Formatter (e.g. Prettier) | Consistent formatting |
| Linter (e.g. ESLint) | Suspicious patterns and selected conventions |
| Type checker (TypeScript) | Static type constraints |
| Test runner (existing node:test) | Runtime behavior and assertions |
| Mutation testing (e.g. Stryker) | Whether tests detect selected behavior changes |

These tools complement each other. Type checking does not replace runtime input validation; formatting does not establish correctness. Avoid refactoring merely to lower a metric or adding tools that duplicate existing checks.

## Production behavior and failure scenarios

- Booking correctness requires authoritative PostgreSQL constraints and atomic updates; an isolated unit test does not establish concurrency safety.
- Test databases, Redis, buckets, queues and credentials must be separated from production. Never truncate or stop unrelated services.
- Assert both positive responses and absence of unintended writes on rejected requests. Verify rollback after partial failures, not merely status codes.
- Network and asynchronous tests require bounded timeouts and cleanup. Fault injection must be controlled and restored even if assertions fail.
- A green pipeline is necessary evidence, not automatic authorization to merge or deploy. Enforce quality gates via CI/branch protection only with appropriate owner approval.

## Discussion and misconceptions

No additional learner questions were recorded after the explanation before the upload request. Key clarifications from the teaching session:
- E2E testing can be performed through backend HTTP endpoints without frontend screens.
- Fake storage is not proof of real database behavior.
- Spy and mock terminology overlaps in tools; clarify the observation vs expectation role.
- A pure stock predicate cannot prevent overselling on its own.
- 100% coverage can coexist with ineffective assertions; mutation testing provides complementary evidence, not proof of correctness.
- Re-running flaky tests until green is not a fix.
- Cyclomatic complexity counts independent paths, not all paths or required test count.
- The interactive concurrency example in the session depicted an intentionally unsafe worst-case simultaneous stock read, not an actual benchmark.

## Key takeaways and references

Use the cheapest reliable test for each behavior, real integration tests for infrastructure semantics, and a small number of meaningful full-flow tests. Make failures reproducible, assertions behavioral, and dependencies controllable. Quality metrics guide investigation, not substitute for engineering judgment.

Supplementary references:
- Node.js test runner: https://nodejs.org/api/test.html
- Test doubles taxonomy: https://martinfowler.com/articles/mocksArentStubs.html
- Testcontainers for Node.js: https://node.testcontainers.org/
- Stryker mutation testing: https://stryker-mutator.io/
- TypeScript: https://www.typescriptlang.org/docs/
- Prior EventHub lessons: [Concurrency](23-concurrency-parallelism.md), [Real-time backends](26-real-time-backends.md).

## EventHub practical assignment — coding agent handoff

### Problem and learning goal

Strengthen the existing backend regression suite, especially the booking invariant, and assess whether the tests reliably detect faults. No new user-facing feature is required. Learn to select test boundaries, verify real infrastructure behavior, reproduce a failure, evaluate coverage and mutation sensitivity, and make quality checks reproducible.

### Current repository baseline (reviewed at main commit 56213f0d711a3c99e4265aafb36f94256f27aa85)

- `backend/package.json` uses TypeScript/tsx and Node's built-in test runner, with `npm test` running test files serially (`--test-concurrency=1`) and `npm run typecheck` invoking tsc. Do not replace the runner with Jest/Vitest merely because the teaching examples used their syntax.
- `backend/test/bookings.test.ts` exists. Lecture 23 already documented 100 buyers/10 seats, single- and two-process tests, rollback injection, negative inputs, cache consistency and quantity checks. The real booking route is `POST /events/:id/bookings`; the legacy `POST /bookings` was reported as 501.
- Lecture 26 documents 424/424 tests and clean typecheck on its final run, plus SSE/Redis tests. Earlier notes record intermittent restart/job-timeout failures; root causes were not established. These are historical reported results, not newly executed checks.
- No implemented real payments, cancellation or reservation expiry should be assumed; see prior assignment limitations and project spec.

### In scope / expected behavior

1. Inventory current tests and classify them by actual boundary. Identify gaps, duplication, costly setup and known flaky cases. Record baseline commands and results.
2. Add only meaningful missing unit cases for existing rules, particularly valid/invalid quantities and exact remaining capacity. Inject time or external collaborators only where needed, and use minimal refactoring.
3. Reuse PostgreSQL integration tests for atomic decrement, rollback and invalid requests. Preserve existing test-service safeguards. Testcontainers is an optional small lab if justified; no mandatory migration of infrastructure.
4. Verify a realistic HTTP flow using existing auth, event and booking endpoints plus available read/verification mechanisms. Verify authoritative stored rows if a booking read endpoint does not yet exist. Do not create an endpoint solely for this exercise.
5. Audit and rerun the existing concurrency tests and verify inventory/row conservation. Add only missing behavior or stronger assertions. Preserve earlier SSE/cache regressions.
6. Investigate a known flaky test with repeated runs and evidence; repair a verified cause if reproducible. Otherwise document the uncertainty and attempted runs. Do not hide failures with retries or longer sleeps without justification.
7. Produce a reproducible coverage report (choose a compatible tool after inspecting the runtime) and document line/branch/function gaps and any unsupported metric. Use one small mutation experiment on a real existing business rule or isolated illustrative predicate. Prefer minimal tooling.
8. Document a lightweight quality gate with the existing typecheck and test commands; consider lint/format checking only if useful, scoped and approved. Do not change branch protection without approval.

### Suggested sequence

Baseline → identify risk and test gaps → reproduce failure (or temporary mutation) → add failing assertion → minimal fix/restore → refactor if needed → targeted/full suite → coverage and mutation evidence → record results and limitations.

### Acceptance criteria

| Criterion | Observable evidence |
| --- | --- |
| Baseline and regression | Run from backend: npm test and npm run typecheck before and after changes; record versions, commands, counts and actual failures. Preserve earlier functionality. |
| Unit boundary | Existing supported quantity rules tested for zero, negative, fractional, excessive, valid and exact-capacity cases at the appropriate layer; assertions check actual behavior. |
| Integration | Real isolated PostgreSQL verifies committed state, rollback after injected failure, invalid input leaves stock/rows unchanged, and a later valid booking works. |
| E2E | Authenticated attendee books a published eligible event through the existing HTTP API; verify response, identity and durable booking/inventory state; include unauthorized and sold-out negative cases. |
| Concurrency | Reuse lecture 23 experiment: 100 distinct eligible buyers requesting one seat each against ten seats, one and two API processes; under healthy dependencies exactly ten successful bookings, ninety controlled sold-out results, zero remaining seats and ten distinct durable booking rows. Unexpected errors fail the experiment and are reported. |
| Test isolation | Test data/resources are separate from production, setup and cleanup are reproducible, and no real provider side effects occur. Do not enable parallel files until shared fixture isolation is proven. |
| TDD/regression | Demonstrate at least one meaningful red/green cycle; capture the expected reason for failure and subsequent passing assertion. |
| Mutation | Demonstrate a temporary change (e.g. exact-capacity boundary) missed by a deliberately incomplete subset and caught by a stronger assertion, or report actual automated mutation results. Restore original source and verify suite again. |
| Flakiness | Record repeated targeted runs of a known intermittent test, investigate likely dependencies, and state evidence/uncertainty; no false claims of deterministic behavior. |
| Coverage and quality | Report actual coverage and actionable gaps; document repeatable checks and any limitations. No arbitrary coverage target or invented metrics. |

### Important edge cases

Exact remaining capacity, zero stock, malformed/fractional/negative quantities, unauthorized identity, nonexistent or ineligible event, multiple concurrent requests, rollback between decrement and insert, database failure, stale cache, lost real-time notification and nondeterministic test order. Select relevant cases based on actual current behavior; do not redefine existing API contracts.

### Out of scope / deferred

Real payment or email, reservation expiry, cancellation/refunds, new booking read endpoints, frontend E2E, broad architecture rewrite, mandatory full-suite mutation testing, production load tests, new paid infrastructure, branch protection changes and future curriculum. Preserve existing behavior; agree with the owner before expanding scope.

### Prerequisites and unresolved decisions

Inspect current code and test helpers; choose coverage tooling and whether a Testcontainers lab adds educational value. Confirm a verified root cause before fixing a flaky test. Actual coverage, mutation results, test durations and implementation progress remain unknown until the coding agent runs experiments.

## Learning completion (ChatGPT)

- [x] Owner explicitly requested lecture upload (2026-11-29).
- [x] Conceptual notes, discussion and assignment documented.
- [x] Learning status updated independently in docs/PROGRESS.md in the same commit.

## Implementation evidence (coding agent; initially pending)

Preserve the teaching material. Append environment, commands, actual results, red/green evidence, coverage and mutation reports, known limitations, decisions and commit/PR links. Do not claim experiments were run in this documentation session.

- [ ] Implementation or reproducible experiment.
- [ ] Acceptance criteria demonstrated.
- [ ] Negative cases and regression checks.
- [ ] Implementation progress updated and learner confirmed.

### Implementation evidence (coding agent, 2026-11-30)

Environment: Node v24.22.1, `tsx`, Node built-in test runner, local Docker Compose services (`npm run db:up`: PostgreSQL 17, two Redis, RustFS), database `eventhub_test`. Baseline taken on main after pulling the lecture note.

| Check | Command (from `backend/`) | Result |
| --- | --- | --- |
| Baseline | `npm run typecheck`; `npm test` | typecheck clean; 424/424 pass, ~101 s (one run) |
| After changes | `npm run typecheck`; `npm test --experimental-test-coverage` (see Coverage) | typecheck clean; **430/430 pass** (one run, 6 new tests) |

**Inventory.** Unit-only: `validation`, `router`, `jwt-lab`, `image`, parts of `config`. HTTP against the real app: `routing-v1`, `rest-api-design`, `validation-http`, `auth`, `modify-event`, `head-options-cors`. Real PostgreSQL: `bookings`, `postgres`, `scaling`, `realtime`. Gaps found: `validateBookingInput` in `src/modules/bookings/service.ts` (used by the real route) had no direct unit test (`validation.test.ts` tests an older function of the same name in `src/validation.ts`); exact remaining capacity and zero stock had no explicit test on the booking route.

**Tests added (6).** `test/booking-input.test.ts` (4 unit tests: default quantity, inclusive bounds 1 and `MAX_QUANTITY`, zero/negative/over-max/fractional/NaN/Infinity/non-number, non-object body). `test/bookings.test.ts` (2 integration tests over HTTP + PostgreSQL: exact remaining capacity then sold out, stock never negative; zero stock refuses valid requests and writes nothing). They passed on first run because they pin existing behavior; no red/green cycle was needed for them, so the red/green evidence below comes from the mutation and flaky-test work.

**Mutation experiments (manual, source restored with `git checkout` afterwards).**
1. Capacity check `seats >= $2` -> `seats > $2` in `src/modules/bookings/repository.ts`: 3 of 11 tests in `bookings.test.ts` failed (100/10 single process, 100/10 two processes, new exact-capacity test). The pre-existing concurrency tests already kill this mutant, so it does not show a gap in the old suite. An attempt to run the file without the new test (`--test-name-pattern`) did not exclude it, so no with/without comparison was made.
2. `q > MAX_QUANTITY` -> `q >= MAX_QUANTITY` in `validateBookingInput`: the 9 pre-existing tests in `bookings.test.ts` all passed (mutant survived: no test sent exactly 10 seats); the new zero-stock test (sends 10, expects 409, got 422) and the new unit bounds test failed (mutant killed). Limitation: other test files (`realtime`, `layers`, `validation-http`) were not completed against this mutant (run timed out), so survival is verified only for the old `bookings.test.ts`. One interrupted run left the mutant in the working tree; it was found and reverted before continuing.

**Flaky-test investigation.** `data written before an app restart is readable after it` (`test/postgres.test.ts`) and `process: SIGINT is handled like SIGTERM` (`test/shutdown.test.ts`), each run 15 times in isolation: SIGINT 15/15 pass (no failure reproduced; no cause claimed). Restart test: 14/15 pass, run 6 hung until the 90 s timeout. Log of that run: `EADDRINUSE` on 127.0.0.1:33234 — the test picked a random port in 20000-40000 (overlaps Linux's ephemeral range), the child server died before printing "listening", and the test waited forever. Fix: the test now asks the OS for a free port (`listen(0)`) and rejects if the child exits before listening. After the fix: 15/15 pass. This is one observed failure; that it explains the restart failures recorded in lectures 22-23 is a hypothesis, not verified. The same random-port pattern remains in `config.test.ts`, `realtime.test.ts` and `shutdown.test.ts` (not changed).

**Coverage.** `node --test --experimental-test-coverage` (Node's built-in V8 coverage; no extra dependency), `--test-coverage-include='src/**'`, whole suite serial: all files line 98.57 %, branch 91.36 %, functions 91.90 %. `src/modules/bookings/*` is 100 % line/branch/function. Largest gaps: `src/db/seed.ts` 54.8 % lines (demo seeding, only exercised by the restart test), `object-store.ts` branch 69.7 %, `redis-broker.ts` branch 72.2 % / functions 66.7 %, `realtime/controller.ts` branch 77.8 %, `assets/controller.ts` lines 87.8 %. Coverage measures execution only: mutant 2 survived the old bookings tests although `bookings/service.ts` is fully covered. No coverage threshold was set.

**Quality gate (documented, not enforced).** `cd backend && npm run typecheck && npm test`; optional `npm test -- --experimental-test-coverage` for the report. No lint/format tooling or CI/branch-protection changes were introduced (needs owner approval).

**Not done / limitations.** No Testcontainers lab and no automated Stryker run (optional). The full authenticated E2E criterion relies on existing `bookings.test.ts` (401/404/409/identity/row checks); no new E2E was added. 424 -> 430 counts are single runs. Implementation status remains pending owner confirmation; changes are uncommitted.
