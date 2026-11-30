// Lecture 29: fetch from the Prism mock (npm run api:mock, no database) and judge each response
// with the same checker the real-API contract tests use. usage: tsx experiments/mock-conformance.ts
import { conforms } from "../test/contract-lib.ts";

const base = process.env["MOCK_URL"] ?? "http://127.0.0.1:4010";
const auth = { Authorization: "Bearer mock", "Content-Type": "application/json" };
const cases = [
  ["get", "/api/v1/events/{id}", "/api/v1/events/1", {}, undefined],
  ["get", "/api/v1/events", "/api/v1/events?limit=2", {}, undefined],
  ["post", "/api/v1/events/{id}/bookings", "/api/v1/events/1/bookings", auth, '{"quantity":2}'],
  ["get", "/api/v1/auth/me", "/api/v1/auth/me", auth, undefined],
] as const;
let failed = 0;
for (const [method, path, url, headers, body] of cases) {
  const res = await fetch(base + url, { method: method.toUpperCase(), headers, body });
  try {
    await conforms(res, { method, path, status: res.status });
    console.log(`ok   ${method.toUpperCase()} ${url} -> ${res.status}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${method.toUpperCase()} ${url}: ${(e as Error).message}`);
  }
}
process.exit(failed ? 1 : 0);
