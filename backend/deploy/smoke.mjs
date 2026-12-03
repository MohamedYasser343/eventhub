// Lecture 31: post-deploy smoke test. Plain Node (no dependencies, no tsx) so it runs anywhere.
// Usage: node deploy/smoke.mjs http://127.0.0.1:58180 [eventId]
// Probes only prove the process answers; these checks exercise real paths through PostgreSQL:
// readiness, a public read, register -> login -> authenticated read, and (if an event id is given)
// one booking. Every account is synthetic and random. Exit code 0 = pass, 1 = fail.
import { randomBytes } from "node:crypto";

const base = process.argv[2];
const eventId = process.argv[3];
if (!base) {
  console.error("usage: node deploy/smoke.mjs <baseUrl> [eventId]");
  process.exit(2);
}

const checks = [];
async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json };
}
async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail });
  } catch (err) {
    checks.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

await check("live", async () => { const r = await call("GET", "/health/live"); expect(r.status === 200, `status ${r.status}`); });
await check("ready", async () => { const r = await call("GET", "/health/ready"); expect(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`); });
await check("list events", async () => { const r = await call("GET", "/api/v1/events?limit=1"); expect(r.status === 200, `status ${r.status}`); });

const username = `smoke_${randomBytes(4).toString("hex")}`;
const password = randomBytes(18).toString("base64url");
let token;
await check("register", async () => { const r = await call("POST", "/api/v1/auth/register", { username, password }); expect(r.status === 201, `status ${r.status}`); });
await check("login", async () => {
  const r = await call("POST", "/api/v1/auth/login", { username, password });
  expect(r.status === 200 && r.json?.token, `status ${r.status}`);
  token = r.json.token;
});
await check("me", async () => { const r = await call("GET", "/api/v1/auth/me", undefined, token); expect(r.status === 200 && r.json?.username === username, `status ${r.status}`); });
if (eventId) {
  await check(`book event ${eventId}`, async () => {
    const r = await call("POST", `/api/v1/events/${eventId}/bookings`, { quantity: 1 }, token);
    expect(r.status === 201, `status ${r.status} ${JSON.stringify(r.json)}`);
    return `booking ${r.json?.data?.id ?? "?"}, seatsLeft ${r.json?.seatsLeft}`;
  });
}

for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
const failed = checks.filter((c) => !c.ok).length;
console.log(failed ? `smoke: ${failed} check(s) failed` : `smoke: all ${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
