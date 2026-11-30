# ADR-027: OpenAPI contract, conformance tests and a minimal compatibility check

Status: Proposed (awaiting owner review)
Date: 2026-11-30
Related lecture: [29 — OpenAPI Standard](../lectures/29-openapi.md)

## Context
The API had no machine-readable description; consumers and tests relied on prose and the code. Lecture 29 asks for a contract that is verified against the real server, without changing business behavior.

## Decision
- **Design-first file, written from observed behavior:** `docs/api/openapi.yaml` (OpenAPI 3.1.0). Scope: `/health*` and the `/api/v1` events, accounts, bookings and tickets. Excluded and listed in the file: legacy unversioned routes, `/internal/metrics`, OPTIONS/HEAD, 405 answers, the `POST /bookings` 501 stub, covers/uploads/assets and the SSE stream.
- **Errors are documented as they are.** The API currently has four error shapes (`{error}`, `{error,details,errors}`, `{error,details}` for register 422, `{error,code,detail}` for booking 409). They are modelled separately; unifying them is a behavior change and is proposed, not done.
- **Conformance:** `backend/test/contract.test.ts` (+ `contract-lib.ts`) sends real requests to the test server and checks documented status, media type, declared headers and the body against the JSON Schema (ajv 2020-12). Response schemas use `additionalProperties: false`, so a leaked internal field fails.
- **Lint:** Redocly CLI (`redocly.yaml`, recommended ruleset, three documented exceptions).
- **Types:** `openapi-typescript` generates `src/api-types.generated.ts`; `test/api-types.check.ts` ties `Booking`, `Event`, `Ticket` to it in both directions so `npm run typecheck` is the compile-time check.
- **Compatibility:** a small in-repo script (`backend/tools/api-compat.ts`) compares the contract to a committed baseline (`docs/api/baseline/openapi.v1.yaml`). An intentional break is accepted by refreshing the baseline in the same PR, which makes it visible in review. Its blind spots are listed in the script header; `oasdiff` is the recommended replacement when the project needs full coverage.
- **Docs UI:** Swagger UI from the pinned `swagger-ui-dist` package, served locally by `backend/tools/serve-api-docs.ts` (allowlisted files only).
- **CI:** none existed. `.github/workflows/api-contract.yml` runs only the service-free checks (lint, compat, generated types current, typecheck). Contract tests need PostgreSQL/Redis, so they run in `npm test` locally; adding services to CI is left to the owner.

## Trade-offs and consequences
- The contract and the code can still disagree where no test looks (documented-but-untested: 429, 413, 503 readiness, covers/uploads, SSE). The contract tests are samples, not proof.
- The compat script is intentionally smaller than a real tool; it can miss breaking changes it does not model.
- The mock server is Prism 5.16.0, a pinned devDependency (`npm run api:mock`); `overrides` fix lodash and uuid; one faker advisory remains accepted (override breaks Prism; dev-only, no untrusted templates; see evidence). Revisit when Prism or postman-collection moves off faker 5.
- No runtime response validation was added to the server (deferred by the assignment).
- Reversible: delete `docs/api`, the test files, `tools/`, the generated types and the devDependencies; no production code changed.
