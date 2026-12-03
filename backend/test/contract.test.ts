import { test } from "node:test";
import assert from "node:assert/strict";
import { conforms, spec } from "./contract-lib.ts";
import { userToken, useServer } from "./helpers.ts";
import { MockPayProvider } from "../src/modules/webhooks/mock-provider.ts";

// Lecture 29 contract tests. They ask ONE question: does what the real server sends match the
// OpenAPI description (status documented, media type, declared headers, body schema)? Business
// rules and concurrency stay in their own test files. Each case names the template, method and
// status explicitly, so an undocumented status fails instead of passing by accident.

const srv = useServer(); // admin token injected by default; X-Test-Anon opts out

const json = { "Content-Type": "application/json" };
const anon = { "X-Test-Anon": "1" };

test("the description itself documents every operation this file exercises", () => {
  for (const [path, method] of [
    ["/api/v1/events", "get"], ["/api/v1/events", "post"], ["/api/v1/events/{id}", "get"],
    ["/api/v1/events/{id}/bookings", "post"], ["/api/v1/auth/login", "post"],
  ] as const) assert.ok(spec.paths[path][method], `${method} ${path}`);
});

test("health: all three probes", async () => {
  await conforms(await fetch(`${srv.base}/health`), { method: "get", path: "/health", status: 200 });
  await conforms(await fetch(`${srv.base}/health/live`), { method: "get", path: "/health/live", status: 200 });
  await conforms(await fetch(`${srv.base}/health/ready`), { method: "get", path: "/health/ready", status: 200 });
});

test("auth: register, login, me, logout and their failure outcomes", async () => {
  const u = `c_${process.pid}_${Date.now() % 100000}`;
  const pw = "contract-test-passw0rd";
  const body = JSON.stringify({ username: u, password: pw });
  const reg = { method: "post", path: "/api/v1/auth/register" } as const;
  await conforms(await fetch(`${srv.base}/api/v1/auth/register`, { method: "POST", headers: { ...json, ...anon }, body }), { ...reg, status: 201 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/register`, { method: "POST", headers: { ...json, ...anon }, body }), { ...reg, status: 409 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/register`, { method: "POST", headers: { ...json, ...anon }, body: JSON.stringify({ username: "x", password: "short" }) }), { ...reg, status: 422 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/register`, { method: "POST", headers: { ...json, ...anon }, body: "{nope" }), { ...reg, status: 400 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/register`, { method: "POST", headers: { "Content-Type": "text/plain", ...anon }, body }), { ...reg, status: 415 });

  const login = { method: "post", path: "/api/v1/auth/login" } as const;
  const ok = (await conforms(await fetch(`${srv.base}/api/v1/auth/login`, { method: "POST", headers: { ...json, ...anon }, body }), { ...login, status: 200 })) as { token: string };
  await conforms(await fetch(`${srv.base}/api/v1/auth/login`, { method: "POST", headers: { ...json, ...anon }, body: JSON.stringify({ username: u, password: "wrong-wrong-wrong" }) }), { ...login, status: 401 });

  const auth = { Authorization: `Bearer ${ok.token}` };
  await conforms(await fetch(`${srv.base}/api/v1/auth/me`, { headers: auth }), { method: "get", path: "/api/v1/auth/me", status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/me`, { headers: anon }), { method: "get", path: "/api/v1/auth/me", status: 401 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/logout`, { method: "POST", headers: auth }), { method: "post", path: "/api/v1/auth/logout", status: 204 });
  await conforms(await fetch(`${srv.base}/api/v1/auth/me`, { headers: auth }), { method: "get", path: "/api/v1/auth/me", status: 401 }); // token is dead
});

test("events: list, search, read, conditional read", async () => {
  const list = { method: "get", path: "/api/v1/events" } as const;
  await conforms(await fetch(`${srv.base}/api/v1/events`), { ...list, status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/events?sort=-seats&limit=1&page=1&minSeats=0`), { ...list, status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/events?page=9999`), { ...list, status: 200 }); // past the end: empty data
  await conforms(await fetch(`${srv.base}/api/v1/events?limit=101`), { ...list, status: 400 });
  await conforms(await fetch(`${srv.base}/api/v1/events?page=1&page=2`), { ...list, status: 400 });

  const search = { method: "get", path: "/api/v1/events/search" } as const;
  await conforms(await fetch(`${srv.base}/api/v1/events/search?q=event`), { ...search, status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/events/search`), { ...search, status: 400 });

  const get = { method: "get", path: "/api/v1/events/{id}" } as const;
  const first = await fetch(`${srv.base}/api/v1/events/1`);
  const etag = first.headers.get("etag")!;
  await conforms(first, { ...get, status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/events/1`, { headers: { "If-None-Match": etag } }), { ...get, status: 304 });
  await conforms(await fetch(`${srv.base}/api/v1/events/999999`), { ...get, status: 404 });
});

test("events: create, replace, patch, delete and their failure outcomes", async () => {
  const create = { method: "post", path: "/api/v1/events" } as const;
  const res = await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: json, body: JSON.stringify({ name: "Contract Fest", seats: 5 }) });
  const created = (await conforms(res, { ...create, status: 201 })) as { id: number };
  await conforms(await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: json, body: JSON.stringify({ name: "", seats: -1 }) }), { ...create, status: 422 });
  await conforms(await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: json, body: "{" }), { ...create, status: 400 });
  await conforms(await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "x" }), { ...create, status: 415 });
  await conforms(await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: { ...json, ...anon }, body: "{}" }), { ...create, status: 401 });
  const attendee = await userToken(srv.base, "attendee");
  await conforms(await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: { ...json, Authorization: `Bearer ${attendee.token}` }, body: JSON.stringify({ name: "x", seats: 1 }) }), { ...create, status: 403 });

  const url = `${srv.base}/api/v1/events/${created.id}`;
  await conforms(await fetch(url, { method: "PUT", headers: json, body: JSON.stringify({ name: "Contract Fest 2", seats: 6 }) }), { method: "put", path: "/api/v1/events/{id}", status: 200 });
  await conforms(await fetch(url, { method: "PUT", headers: json, body: JSON.stringify({ name: 1 }) }), { method: "put", path: "/api/v1/events/{id}", status: 422 });
  await conforms(await fetch(url, { method: "PATCH", headers: json, body: JSON.stringify({ seats: 7 }) }), { method: "patch", path: "/api/v1/events/{id}", status: 200 });
  await conforms(await fetch(url, { method: "PATCH", headers: json, body: "{}" }), { method: "patch", path: "/api/v1/events/{id}", status: 422 });
  await conforms(await fetch(`${srv.base}/api/v1/events/999999`, { method: "PATCH", headers: json, body: JSON.stringify({ seats: 1 }) }), { method: "patch", path: "/api/v1/events/{id}", status: 404 });
  await conforms(await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${attendee.token}` } }), { method: "delete", path: "/api/v1/events/{id}", status: 403 });
  await conforms(await fetch(url, { method: "DELETE" }), { method: "delete", path: "/api/v1/events/{id}", status: 204 });
  await conforms(await fetch(url), { method: "get", path: "/api/v1/events/{id}", status: 404 });
});

test("bookings: success, empty body, invalid, unknown event, unauthenticated, sold out", async () => {
  const buyer = await userToken(srv.base, "attendee");
  const auth = { Authorization: `Bearer ${buyer.token}` };
  const book = { method: "post", path: "/api/v1/events/{id}/bookings" } as const;
  const made = await fetch(`${srv.base}/api/v1/events`, { method: "POST", headers: json, body: JSON.stringify({ name: "Booking Contract", seats: 3 }) });
  const { id } = (await made.json()) as { id: number };
  const url = `${srv.base}/api/v1/events/${id}/bookings`;

  await conforms(await fetch(url, { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ quantity: 2 }) }), { ...book, status: 201 });
  await conforms(await fetch(url, { method: "POST", headers: auth }), { ...book, status: 201 }); // empty body = one seat (3 -> 0)
  await conforms(await fetch(url, { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ quantity: 1 }) }), { ...book, status: 409 }); // sold out
  await conforms(await fetch(url, { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ quantity: 11 }) }), { ...book, status: 422 });
  await conforms(await fetch(url, { method: "POST", headers: { ...json, ...auth }, body: "{" }), { ...book, status: 400 });
  await conforms(await fetch(`${srv.base}/api/v1/events/999999/bookings`, { method: "POST", headers: auth }), { ...book, status: 404 });
  await conforms(await fetch(url, { method: "POST", headers: anon }), { ...book, status: 401 });
});

test("tickets: per-event, own list, own ticket, someone else's is a 404", async () => {
  await conforms(await fetch(`${srv.base}/api/v1/events/1/tickets`), { method: "get", path: "/api/v1/events/{id}/tickets", status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/events/999999/tickets`), { method: "get", path: "/api/v1/events/{id}/tickets", status: 404 });
  await conforms(await fetch(`${srv.base}/api/v1/me/tickets`), { method: "get", path: "/api/v1/me/tickets", status: 200 });
  await conforms(await fetch(`${srv.base}/api/v1/me/tickets`, { headers: anon }), { method: "get", path: "/api/v1/me/tickets", status: 401 });
  await conforms(await fetch(`${srv.base}/api/v1/tickets/T-1-1`), { method: "get", path: "/api/v1/tickets/{id}", status: 404 });
  await conforms(await fetch(`${srv.base}/api/v1/tickets/T-1-1`, { headers: anon }), { method: "get", path: "/api/v1/tickets/{id}", status: 401 });
});

test("the checker rejects what the contract forbids (self-test)", async () => {
  const bad = (body: unknown, status = 200, ct = "application/json; charset=utf-8") =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": ct, "cache-control": "no-store" } });
  const get = { method: "get", path: "/api/v1/auth/me", status: 200 } as const;
  await assert.rejects(conforms(bad({ id: 1, username: "a" }), get), /schema/); // required role missing
  await assert.rejects(conforms(bad({ id: 1, username: "a", role: "admin", passwordHash: "x" }), get), /schema/); // leaked field
  await assert.rejects(conforms(bad({ id: 1, username: "a", role: "admin" }, 200, "text/html"), get), /media type/);
  await assert.rejects(conforms(bad({}, 418), { ...get, status: 418 }), /does not document status 418/);
});

test("webhooks: mock payment receiver accepted, duplicate and rejected outcomes", async () => {
  const mp = new MockPayProvider(process.env["MOCKPAY_WEBHOOK_SECRET"]!);
  const op = { method: "post", path: "/api/v1/webhooks/mockpay" } as const;
  const target = `${srv.base}/api/v1/webhooks/mockpay`;
  const body = JSON.stringify({ id: `evt_contract_${process.pid}`, type: "noise.contract", data: {} });
  await conforms(await mp.send(target, body), { ...op, status: 200 });
  await conforms(await mp.send(target, body), { ...op, status: 200 });
  await conforms(await mp.send(target, body, { signature: null }), { ...op, status: 401 });
  await conforms(await mp.send(target, "{nope"), { ...op, status: 400 });
  await conforms(await mp.send(target, JSON.stringify({ id: "bad", type: "x.y" })), { ...op, status: 422 });
  await conforms(await fetch(target, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }), { ...op, status: 415 });
});
