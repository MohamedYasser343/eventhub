# ADR-026: Twelve-factor audit and the minimal fixes it justified

Status: Accepted (owner confirmed 2026-11-30)
Date: 2026-11-30
Related lecture: [28 — The Twelve-Factor App](../lectures/28-twelve-factor-app.md)

## Context
Lecture 28 asks for an evidence-backed audit, not a feature. Running the existing image under real conditions showed two defects in factor VII and one gap against the "release is a build artifact" claim:
- The API bound `127.0.0.1` unconditionally. Inside a container a published port (`-p`) therefore never reached it (observed: `000` from the host, while `--network host` returned 200).
- An occupied port crashed with an unhandled `'error'` event and a stack trace.
- There is no build step: the image runs TypeScript through `tsx` at start-up.

## Options
1. Do nothing and only document the gaps.
2. Make the listen interface configuration (`HOST`), keep loopback as the default, set `0.0.0.0` in the Dockerfile; handle the listen error explicitly.
3. Compile to JavaScript and ship `dist/` (deferred: a build pipeline is a larger change that needs approval).

## Decision
Owner confirmed lecture 28 implementation on 2026-11-30. Option 2 now; option 3 is recorded as a proposal, not implemented. `HOST` must be an IP address (hostnames are rejected so the value cannot silently resolve to something unexpected). The default stays `127.0.0.1`, so local development, tests and the existing replica scripts behave exactly as before.

## Trade-offs and consequences
- A container now listens on all of its interfaces; exposure is controlled by how the port is published. Do not publish it publicly without a TLS-terminating proxy.
- The listen-error handler exits with code 1 and one line on stderr; it does not run the graceful-shutdown steps because nothing has started serving yet.
- Reversible: unset `HOST` to return to loopback.

## Evidence
See the implementation evidence in the lecture note. Tests: `HOST` parsing (default, accept, reject) and occupied-port exit behaviour in `backend/test/config.test.ts`. Untested: behaviour behind a real reverse proxy or orchestrator.
