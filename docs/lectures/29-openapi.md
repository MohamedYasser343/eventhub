# Video 29 — OpenAPI Standard

- Video URL: https://www.youtube.com/watch?v=CwKsU84jIWs&list=PLui3EUkuMTPgZcV0QhQrOcwMPcBCcd_Q1&index=29
- Playlist position: 29 in the EventHub sequence (distinct from creator topic numbering).
- Date: 2026-11-30
- Learning status: Complete (owner explicitly requested GitHub upload).
- Implementation status: Complete (owner confirmed 2026-11-30; see evidence at the end).
- Source limitations: The learning session identified the video from its published metadata and outline; the full original transcript and recording were not independently reviewed. The explanations, tool examples and EventHub assignment below are supplementary teaching based on the OpenAPI standard, not a verbatim transcript.

## Learning objectives

- Explain the problem of incompatible assumptions between HTTP API consumers and producers.
- Read and design a machine-readable OpenAPI description; distinguish it from Swagger UI.
- Distinguish schema validation, business validation, authorization and concurrency correctness.
- Compare code-first and design-first workflows and explain contract drift.
- Use a contract to enable documentation, mock servers, generated clients, linting, contract testing and compatibility checks.
- Understand the benefits and limits of a shared contract for independent engineering teams and coding agents.

## Concepts and internal mechanisms

### The problem: HTTP does not provide application-specific signatures

A local typed function exposes its argument and return types to callers. HTTP defines methods, status codes, headers and message semantics, but does not inherently specify the fields expected by a particular application. Consumers may assume incompatible property names, types or response formats. Independently maintained prose documentation can become stale.

OpenAPI is a language-independent, machine-readable description of an HTTP interface. It describes the available operations, parameters, request bodies, media types, responses, reusable schemas and security requirements. It does not prescribe database design, framework, implementation or domain state transitions.

```mermaid
flowchart TD
  C[OpenAPI contract] --> D[Interactive documentation]
  C --> M[Mock server]
  C --> G[Generated types and clients]
  C --> T[Contract tests]
  B[Real backend] --> T
  T --> V[Verify conformance]
```

OpenAPI was formerly known as the Swagger Specification. Swagger UI is a tool that renders a description into interactive documentation; Scalar and Redoc are alternatives. The specification is not a running server.

### Anatomy of a description

The following is an illustrative contract fragment, not a verified copy of the current EventHub route. The earlier progress tracker records the real booking route as POST /events/:id/bookings; inspect its actual version prefix, payload, status codes and response before documenting it. The example uses OpenAPI 3.1.0 for teaching, not as a claim that it is the newest version.

```yaml
openapi: 3.1.0
info:
  title: EventHub API (illustrative)
  version: 1.0.0
servers:
  - url: https://api.eventhub.example
paths:
  /events/{id}/bookings:
    post:
      operationId: createBooking
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: integer
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [quantity]
              properties:
                quantity:
                  type: integer
                  minimum: 1
                  maximum: 10
      responses:
        '201':
          description: Booking created
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Booking'
        '400':
          description: Invalid input
        '409':
          description: Tickets unavailable
components:
  schemas:
    Booking:
      type: object
      required: [id, status]
      properties:
        id:
          type: integer
        status:
          type: string
          enum: [confirmed, pending]
```

The top-level openapi field identifies the specification version; info.version is the API's own version. Paths and methods define operations. Path parameters must be declared and required. Query, header and cookie parameters are also supported. Request body requiredness is separate from required object properties. Responses are keyed by status code, with descriptions and content schemas where applicable. Components hold reusable schemas, parameters, responses and security schemes. A local JSON Pointer such as #/components/schemas/Booking refers to a reusable definition; it does not copy a runtime object. Examples help communicate behavior but do not replace schemas or tests. OpenAPI 3.1 uses a JSON Schema-based dialect.

Security schemes can describe bearer authentication, cookies, API keys and OAuth flows as applicable. A security requirement identifies how an operation is authenticated; it does not enforce access control or resource ownership. Never document secrets or use real credentials in examples.

### Runtime validation

The YAML or JSON document is descriptive data. A compatible validator or framework must read the description and enforce its constraints. A native Node HTTP application can keep its existing runtime validation and independently test conformance; a second runtime validation layer is optional, not automatically necessary.

```mermaid
flowchart TD
  R[HTTP request] --> P[Route and parse]
  P --> S[Schema validation]
  S -->|Invalid| E[Documented client error]
  S -->|Valid| A[Authorization and business rules]
  A --> D[Database transaction]
  D --> O[Serialize actual response]
  O --> T[Response conformance check in tests]
```

A quantity must be an integer within the documented bounds. Rejecting invalid input does not prove the event exists, is bookable, belongs to the correct organizer or has sufficient inventory. Business rules and PostgreSQL transactions enforce those invariants. Authentication and authorization may run before schema validation depending on route policy. A generated TypeScript number type cannot enforce a minimum or maximum at runtime. A schema may permit additional properties by default; specify closed objects only when that matches the actual contract. Do not silently coerce strings to integers unless the parsing and validation policy allows it.

### Code-first versus design-first

| Approach | Starting point | Benefits | Limitations |
| --- | --- | --- | --- |
| Code-first | Routes, DTOs or annotations | Useful for existing systems and rapid prototyping | Generated descriptions may be incomplete; internal code choices can drive public design |
| Design-first | Reviewed OpenAPI document | Parallel development, explicit contract review and easier mock-first integration | Requires upfront design, tooling and continued conformance checks |
| Hybrid | Describe current implementation, then design future changes first | Incremental adoption without rewriting existing behavior | Requires a clear authority and drift checks |

The suggested EventHub approach is hybrid: establish a reviewed baseline for the existing API, then review future contract changes before implementation. Define one authoritative description; do not independently maintain incompatible sources. The learner's Node/TypeScript native HTTP stack does not need to migrate to NestJS merely to generate documentation.

### Tooling and workflows

- Interactive documentation: render the same description with Swagger UI or Scalar. Restrict interactive execution against sensitive environments.
- Mock server: Prism can generate responses from examples and schemas before the real backend exists. It does not make bookings, persist records or reproduce inventory races.
- Generated types/clients: openapi-typescript can create compile-time TypeScript types; other generators produce SDKs. Generated code does not replace runtime checks. Pin tool versions and review generated differences.
- Linting: Spectral or equivalent can validate style and organization, such as unique operation IDs and documented error responses. Structural validity and style are not runtime conformance.
- Contract testing: Schemathesis or a compatible validator/test harness can exercise the real HTTP application and compare status, media type and body to the description. Generated cases complement existing deterministic unit/integration/concurrency tests; isolate authenticated and mutating tests from real environments.
- Breaking-change detection: oasdiff or equivalent can compare baseline and proposed descriptions. It detects many structural incompatibilities, not every semantic change. A change in cancellation policy or authorization can break consumers even if the schema is unchanged.

Illustrative local commands (choose and pin compatible versions during implementation; not executed in this learning session):

```sh
npx @stoplight/prism-cli mock docs/api/openapi.yaml
npx openapi-typescript docs/api/openapi.yaml -o /tmp/eventhub-api-types.ts
```

```mermaid
flowchart LR
  R[Requirements] --> S[Review API description]
  S --> L[Spec lint]
  L --> B[Implement server]
  L --> F[Mock or generate client]
  B --> T[Contract tests]
  F --> T
  T --> D[Compatibility check]
  D --> P[Release]
```

### Compatibility and API drift

API drift means observed implementation and description diverge. Contract tests detect examples of divergence, but cannot exhaust every input or prove business invariants. Compatibility is directional and depends on client assumptions. Adding a required request property, removing an existing required response property or changing an identifier's type is generally breaking. Adding an optional request field or response field is generally compatible if old clients tolerate it; strict decoders and enum expansion can still break consumers. Preserve old clients during rolling releases; mobile applications are not upgraded simultaneously with the server. Changes to defaults, semantics, permission requirements or error behavior also deserve review.

### Production behavior and failure scenarios

- An otherwise successful 201 response with renamed required properties is a contract violation even if persistence worked.
- A valid request can legitimately produce an authorization error, conflict or dependency failure. Document real status codes and safe structured error shapes; avoid claiming unsupported outcomes.
- Enabling response validation on every production request adds cost and may expose a new failure mode; start with test-time verification and assess runtime use separately.
- Swagger UI's Try it out feature and generated examples must not leak credentials or run unintended production mutations. Publish only approved public-facing operations.
- A mock server is not a security or reliability test. Schema fuzzing can mutate state and must run against disposable fixtures with bounded cases, timeouts and cleanup.
- OpenAPI can describe HTTP endpoints used by file uploads and SSE, but it cannot fully express stream timing, reconnect guarantees, multipart lifecycle or asynchronous message semantics. Describe HTTP portions accurately and keep protocol-specific semantics in separate prose/tests. AsyncAPI can describe messaging interfaces; GraphQL schemas and Protocol Buffers are alternatives for their respective protocols.
- API descriptions and generated clients must be versioned, reviewed and tested together. Avoid speculative endpoints and accidental exposure of internal services.

### Shared contract for AI-assisted development

Backend, frontend and QA agents can consume the same reviewed description instead of independently guessing payloads. Mocking and generated clients support parallel work, and independent conformance checks provide evidence. The contract can reduce context duplication but does not replace product requirements, authorization policies, domain invariants or human review. No token savings were measured.

## Discussion and misconceptions

No additional learner question was recorded before the upload request. The mentor posed an unanswered scenario: two concurrent buyers both successfully book the last ticket, despite valid schemas and successful contract tests. The learner's answer was not recorded. Suggested revision answer (not attributed to the learner): this is a domain concurrency/inventory invariant failure, potentially a transaction or atomic update defect. A documented sold-out response may be part of the contract, but schema checks alone cannot establish the invariant. Reuse the lecture 23 concurrency tests and atomic PostgreSQL inventory allocation.

Common misconceptions:
- OpenAPI and Swagger UI are not interchangeable terms.
- Valid YAML is not necessarily a valid or accurate OpenAPI description.
- A documented validation rule does not enforce itself.
- TypeScript types disappear at runtime; a generated client is not a validator or authorization system.
- An API returning the expected HTTP status can still violate its response schema.
- Contract testing does not replace business, security, concurrency or end-to-end testing.
- Mock responses do not demonstrate persistence or transaction correctness.

## Key takeaways and references

One reviewed machine-readable HTTP interface can drive documentation, mocks, types, verification and compatibility checks. Keep implementation and contract aligned and enforce actual domain invariants separately.

- Course video: https://www.youtube.com/watch?v=CwKsU84jIWs
- OpenAPI Specification 3.1.0: https://spec.openapis.org/oas/v3.1.0
- JSON Schema: https://json-schema.org/
- Swagger UI: https://swagger.io/tools/swagger-ui/
- Prism: https://github.com/stoplightio/prism
- Spectral: https://github.com/stoplightio/spectral
- openapi-typescript: https://openapi-ts.dev/
- Schemathesis: https://schemathesis.readthedocs.io/
- oasdiff: https://github.com/oasdiff/oasdiff
- Earlier notes: [REST API design](11-rest-api-design.md), [Validation](09-validation-transformation.md), [Security](20-backend-security.md), [Concurrency](23-concurrency-parallelism.md), [Testing](27-testing-code-quality.md).

## EventHub practical assignment — coding agent handoff

**Problem and learning goal:** Establish a machine-readable HTTP API contract for the existing EventHub backend. Demonstrate how independent consumers can understand, mock and verify the interface, and detect drift without changing the underlying business logic.

**Prerequisites:** Read AGENTS.md, PROGRESS.md, LEARNING_ROADMAP.md, PROJECT_SPEC.md and inspect the current router, DTO/validation code, authentication, errors, tests and scripts. The progress tracker shows lectures 27 and 28 implementation not started; follow milestone ordering and obtain approval before advancing. The learning mentor did not inspect current endpoint implementations or run tests. The progress tracker records POST /events/:id/bookings and SSE, but exact wire contracts must be verified from code and observed behavior.

### Scope and suggested sequence

1. Inventory existing operations and identify actual route prefixes, methods, input shapes, response bodies, status codes, media types and authentication. Agree on public scope, starting with event reads and booking creation; extend to existing public operations incrementally. Explicitly record anything excluded (including streaming-specific semantics).
2. Create docs/api/openapi.yaml using a tool-compatible OpenAPI 3.1 release, reusable schemas and unique operation IDs. Describe actual behavior, not the illustrative payload above. Reuse current validation and safe errors. Avoid exposing internal fields or secrets.
3. Provide interactive API documentation (Swagger UI or Scalar) using the same description; run a local mock server from it with synthetic data.
4. Add a reproducible spec validation/lint command and generated TypeScript types experiment; do not begin a frontend application. Use pinned dependencies and the existing native HTTP stack.
5. Add independent contract verification against the real test API, using existing isolated PostgreSQL/Redis/queue/storage fixtures as necessary. Cover representative success, invalid input, unauthenticated/forbidden requests where applicable, not found, sold out and documented failure outcomes. Keep business and concurrency tests separate.
6. Add CI checks for specification validity and conformance; compare against a known baseline with a breaking-change tool or a documented minimal equivalent. Require explicit review for intentional breaking changes. Use the existing CI setup rather than adding redundant infrastructure.
7. Run a controlled drift experiment: temporarily rename or remove a required response field without updating the description; demonstrate that the targeted contract test fails. Restore the original field and show the test passes. Separately mutate a required request field in a disposable copy of the spec to demonstrate compatibility detection. Do not commit intentionally broken implementation.
8. Record tools and versions, commands, observed results, documented/excluded routes, limitations and regression evidence. Propose any behavior changes separately for owner review.

Suggested layout (adapt to repository conventions): docs/api/openapi.yaml, tests/contract/, and the existing CI workflow or a focused api-contract workflow. Tool names are recommendations, not mandatory technology decisions; choose the smallest compatible set after inspecting the current stack.

### Acceptance criteria

- The OpenAPI document is structurally valid, linted and covers the agreed existing public endpoint scope, including request/response schemas, errors and authentication.
- Interactive documentation uses the same contract; a mock server can return a schema-conforming example without the real database.
- A generated TypeScript type or client experiment demonstrates compile-time shape compatibility, with its runtime limitations recorded.
- Contract tests exercise the real HTTP API against disposable fixtures; expected success and negative cases match documented status, media type and schemas.
- The controlled response drift fails a targeted contract test and restoration passes; a known structural breaking change is detected by the compatibility check.
- CI fails for invalid specifications or tested contract mismatches; intentional compatibility exceptions are documented and reviewed.
- Existing regression and concurrency tests are preserved, including the booking no-oversell invariant and authorization checks. No unsupported business behavior is added.
- Record actual commands and results; do not infer passing tests from generated artifacts or documentation.

### Edge cases

Path parameter parsing, malformed JSON, missing versus null properties, optional versus required fields, unknown properties, bounds and enums, unauthorized/forbidden resources, response content-type mismatches, empty responses, safe error envelopes, strict client compatibility, synthetic mock data and mutating fuzz cases, file upload media types, SSE streams and dependency outages. Document actual behavior rather than force the example schema onto existing routes.

### Deferred

No frontend implementation, migration to another framework, paid API gateway, new infrastructure, real payment/webhooks, new booking states or domain redesign. Do not add global runtime response validation, SDK publishing or full messaging specifications unless separately justified and approved. Preserve previous milestone behavior.

## Learning completion (ChatGPT)

- [x] Owner explicitly requested GitHub upload of the session.
- [x] Conceptual notes, discussion, limitations and assignment documented.
- [x] Learning status updated independently in docs/PROGRESS.md in the same documentation commit.

## Implementation evidence (coding agent; initially pending)

No implementation changes, tests, mock runs or benchmark measurements were performed by the learning mentor. Append actual environment, commands, expected versus observed results, negative cases, regression checks, decisions and links to evidence here.

- [ ] Implementation or reproducible experiment.
- [ ] Acceptance criteria demonstrated.
- [ ] Negative cases and regression checks.
- [ ] Implementation progress updated and learner confirmed.

## Implementation evidence (coding agent, 2026-11-30)

Environment: Linux, Node v24.22.1, branch `feat/lecture-29-openapi`, local PostgreSQL/Redis containers from the existing compose setup. Decisions: [ADR-027](../decisions/027-openapi-contract.md) (proposed).

**Tools (pinned, devDependencies):** `@redocly/cli` 2.85.0, `openapi-typescript` 7.13.0, `ajv` 8.20.0, `ajv-formats` 3.0.1, `yaml` 2.9.1, `swagger-ui-dist` 5.36.0. Install scripts of `msgpackr-extract` and `@scarf/scarf` were not allowed (`allowScripts: false`). `@stoplight/prism-cli` 5.16.0 (pinned devDependency, added after owner approval; `npm audit` first reported 8 findings (7 high), all in Prism's dependency tree. `overrides` in `package.json` now pin `lodash` 4.18.1 and `uuid` 11.1.1 under `postman-collection`, removing 2 root findings; the mock conformance check still passes 4/4. One advisory remains: `@faker-js/faker` <=10.4.0 (GHSA-qxc2-j82w-r537, code execution via `helpers.fake` with attacker-controlled templates), reported as 6 high through the dependency chain. Overriding it to 10.6.0 crashes Prism at start-up (`faker.address` removed; `postman-collection` 4.5.0 and even 5.3.1 pin faker 5.5.3), so it is accepted: Prism only generates data from our local spec, never feeds untrusted templates to faker, and it is a dev-only tool that is not part of the API image.

**Delivered:** `docs/api/openapi.yaml` (OpenAPI 3.1.0, 18 operations: 3 health, 4 auth, 7 events incl. search, 1 booking, 3 ticket reads), `redocly.yaml`, `backend/test/contract.test.ts` + `contract-lib.ts`, `backend/test/api-types.check.ts` + generated `src/api-types.generated.ts`, `backend/tools/api-compat.ts`, `docs/api/baseline/openapi.v1.yaml`, `backend/tools/serve-api-docs.ts`, `.github/workflows/api-contract.yml`. No file under `backend/src` was changed except the generated types file; controllers were only touched temporarily for the drift experiment.

**Documented scope vs excluded:** covered: `/health`, `/health/live`, `/health/ready`, `/api/v1/auth/*`, `/api/v1/events` (list, search, get, create, put, patch, delete), `/events/{id}/bookings`, `/events/{id}/tickets`, `/me/tickets`, `/tickets/{id}`. Excluded: legacy unversioned routes, `/internal/metrics`, OPTIONS/HEAD, 405, `POST /bookings` (501 stub), covers/uploads/assets, SSE stream.

**Commands and observed results**
| Command | Result |
| --- | --- |
| `npm run api:lint` | "Your API description is valid" (first run: 9 errors + 10 warnings; fixed with explicit `security: []` on public operations and tag descriptions; 3 rules switched off in `redocly.yaml` with reasons) |
| `npm run api:test` (8 tests) | 8/8 pass: success and failure outcomes (400, 401, 403, 404, 409, 415, 422, 304, 204, 200/201) for every documented group, empty-body booking, sold-out via a 3-seat event, plus a checker self-test (missing field, leaked field, wrong media type, undocumented status all rejected) |
| `npm run api:types` + `npm run typecheck` | clean |
| `npm run api:compat` | no breaking changes against the baseline |
| `npm test` | 440/440 (432 existing + 8 contract). One earlier full run: 439/440, failing `process: during the drain delay readiness reports draining…` (15 s timeout); `shutdown.test.ts` alone passed 23/23 three times, with and without my changes, so it is the known load-sensitive process test, not caused by this change |

**Controlled drift (not committed):** renamed `seatsLeft` to `seatsRemaining` in `bookings/controller.ts`. `api:test` failed in the booking test: `body violates the schema for post /api/v1/events/{id}/bookings 201: data must have required property 'seatsLeft', data must NOT have additional properties` (7/8 passing). After `git checkout` of the file the suite passed 8/8 and `git status` showed no source change.

**Compile-time experiment:** renaming `Booking.quantity` to `qty` made `tsc` fail in the repository and in `test/api-types.check.ts` (TS2344); restored, typecheck clean. Limit: types check shape only, nothing at runtime.

**Compatibility detection (disposable copies of the spec):** making `quantity` required in `BookingInput` -> `request: property "quantity" is now required` (exit 1); removing `seatsLeft` from the 201 response -> `property "seatsLeft" removed` (exit 1); renaming `/me/tickets` -> `operation removed` (exit 1).

**Mock server (Prism 5.16.0, no database):** `npm run api:mock` served on :4010; `npx tsx experiments/mock-conformance.ts` fetched `GET /api/v1/events/1`, `GET /api/v1/events?limit=2`, `POST /api/v1/events/1/bookings` (201) and `GET /api/v1/auth/me` and ran each through the contract checker: 4/4 ok, exit 0. Mock data is Prism's generated placeholders (`"string"`, `0`), schema-valid only.

**Interactive docs:** `tools/serve-api-docs.ts` served `/` (200), `/openapi.yaml` (200, same file), `swagger-ui-bundle.js` and `.css` (200) and refused `/ui/../package.json` (404). The page was not opened in a browser, so the rendered UI is unverified.

**Not done / limitations**
- Mock server: see "Mock server" above; CI does not run it.
- CI: no workflow existed. The added workflow runs lint, compat, generated-types and typecheck only and was never executed by GitHub. Contract tests need PostgreSQL/Redis and are not in CI.
- Documented but untested by contract tests: 413, 429, 503 readiness, covers/uploads/assets, SSE. 
- Observed API facts the contract records rather than fixes: four different error shapes; `POST /events/{id}/bookings` accepts an empty body; `city` is echoed but does not filter; booking input permits unknown keys (not rejected).
- The compat script is minimal (see its header); real use should adopt a dedicated tool.
- Proposals for owner review (behavior not changed): unify error envelopes; serve the docs from the API process.

- [x] Implementation or reproducible experiment.
- [x] Negative cases and regression checks.
- [x] Acceptance criteria demonstrated, accepted by the owner with open limits: CI workflow not yet executed on GitHub, docs UI not opened in a browser.
- [x] Learner confirmed (2026-11-30).
