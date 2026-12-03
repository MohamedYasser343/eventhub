// Lecture 30 lab: the webhook flows across REAL OS processes (npm run experiment:webhooks).
//   - two API processes (src/server.ts) receive the same signed mock payment event concurrently;
//   - the webhooks worker is started only AFTER the events were accepted (worker down -> pending, recovered);
//   - a booking committed through API A reaches a local mock organizer subscriber through the outbox;
//   - the worker is SIGTERMed and shuts down gracefully.
// Runs against the TEST database (loaded with test/setup.ts, which refuses any name not ending in _test).
// All data synthetic; the secret is the test suite's synthetic value.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pool } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPaymentIntent, createSubscription } from "../src/modules/webhooks/admin.ts";
import { MockPayProvider } from "../src/modules/webhooks/mock-provider.ts";
import { verify } from "../src/modules/webhooks/signature.ts";

const SECRET = process.env["MOCKPAY_WEBHOOK_SECRET"]!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const children: ChildProcess[] = [];

function start(script: string, env: Record<string, string>): ChildProcess {
  // No test/setup.ts in the children: this process already pointed DATABASE_URL at the _test database and set
  // the synthetic secret, and setup.ts would strip the fixture flag the worker needs for the loopback subscriber.
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, ...env, LOG_LEVEL: "info" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.setEncoding("utf8");
  child.stderr!.on("data", (d) => process.stderr.write(`[${env["NAME"]}] ${d}`));
  children.push(child);
  return child;
}
async function waitHttp(base: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health/live`)).ok) return;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`${base} did not start`);
}
async function until(cond: () => Promise<boolean>, what: string): Promise<number> {
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    if (await cond()) return Date.now() - t0;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const q = async <T>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

try {
  await migrate(pool);
  await pool.query("TRUNCATE webhook_inbox, events, users, sessions, rate_limits RESTART IDENTITY CASCADE");
  const [org] = await q<{ id: number }>("INSERT INTO users (username, role, password_hash) VALUES ('lab_org', 'organizer', 'x') RETURNING id");
  await pool.query("INSERT INTO events (owner_id, name, seats) VALUES ($1, 'Synthetic Webhook Lab', 50)", [org!.id]);

  // Local organizer endpoint (fixture policy: loopback http allowed ONLY because WEBHOOK_ALLOW_LOOPBACK_HTTP=1 for the worker).
  let subSecret = "";
  const got: { eventId: string; sigOk: boolean }[] = [];
  const sub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      const ok = verify(req.headers["x-eventhub-signature"] as string, Buffer.concat(chunks), [subSecret], Math.floor(Date.now() / 1000), 300).ok;
      got.push({ eventId: req.headers["x-eventhub-event-id"] as string, sigOk: ok });
      res.writeHead(ok ? 204 : 401).end();
    });
  });
  await new Promise<void>((r) => sub.listen(0, "127.0.0.1", r));
  const subUrl = `http://127.0.0.1:${(sub.address() as AddressInfo).port}/eventhub`;
  subSecret = (await createSubscription(pool, { ownerId: org!.id, url: subUrl, eventTypes: ["booking.created"], policy: { allowLoopbackHttp: true } }) as { secret: string }).secret;

  const portA = 41000 + (process.pid % 1000), portB = portA + 1;
  const apiA = start("src/server.ts", { NAME: "api-a", PORT: String(portA) });
  const apiB = start("src/server.ts", { NAME: "api-b", PORT: String(portB) });
  const A = `http://127.0.0.1:${portA}`, B = `http://127.0.0.1:${portB}`;
  await Promise.all([waitHttp(A), waitHttp(B)]);
  console.log(JSON.stringify({ step: "two API processes up", pids: [apiA.pid, apiB.pid] }));

  // Booking through API A (commits booking + outbox row in one transaction). No worker is running yet.
  await fetch(`${A}/api/v1/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "lab_buyer", password: "lab-buyer-password-123" }) });
  const login = await fetch(`${A}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "lab_buyer", password: "lab-buyer-password-123" }) });
  const { token } = (await login.json()) as { token: string };
  const booked = await fetch(`${A}/api/v1/events/1/bookings`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const bookingId = ((await booked.json()) as { data: { id: number } }).data.id;
  await createPaymentIntent(pool, { id: "pay_lab1", bookingId, amountMinor: 50_000, currency: "EGP" });

  // Same signed event, 10 times, alternating between the two API PROCESSES, all at once.
  const mp = new MockPayProvider(SECRET);
  const pay = { payment_id: "pay_lab1", booking_id: bookingId, amount: 50_000, currency: "EGP" };
  const same = JSON.stringify(mp.event("payment.succeeded", pay, "evt_lab_same"));
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => mp.send(`${i % 2 ? A : B}/api/v1/webhooks/mockpay`, same).then(async (r) => ({ status: r.status, ...((await r.json()) as object) }))));
  const distinct = await mp.send(`${B}/api/v1/webhooks/mockpay`, JSON.stringify(mp.event("payment.succeeded", pay, "evt_lab_other")));
  const forged = await mp.send(`${A}/api/v1/webhooks/mockpay`, same, { signature: mp.sign(Buffer.from(same), undefined, "f".repeat(40)) });
  const stale = await mp.send(`${A}/api/v1/webhooks/mockpay`, same, { timestampSec: Math.floor(Date.now() / 1000) - 600 });
  console.log(JSON.stringify({
    step: "callbacks sent",
    sameEvent: { statuses: [...new Set(answers.map((a) => a.status))], created: answers.filter((a) => !(a as { duplicate?: boolean }).duplicate).length, duplicates: answers.filter((a) => (a as { duplicate?: boolean }).duplicate).length },
    distinctSamePayment: distinct.status, forged: forged.status, stale: stale.status,
  }));
  console.log(JSON.stringify({ step: "worker still down", inbox: await q("SELECT event_id, status FROM webhook_inbox ORDER BY event_id"), payment: (await q<{ status: string }>("SELECT status FROM payment_intents"))[0]?.status, outboxPending: (await q("SELECT id FROM outbox_events WHERE materialized_at IS NULL")).length }));

  // Now start the worker (recovery of everything accepted/committed while it was down).
  const worker = start("src/modules/webhooks/worker-main.ts", { NAME: "worker", WEBHOOK_ALLOW_LOOPBACK_HTTP: "1", WEBHOOK_POLL_MS: "100" });
  const workerLog: string[] = [];
  worker.stdout!.on("data", (d: string) => workerLog.push(...d.trim().split("\n")));
  const ms = await until(async () => got.length >= 1 && (await q("SELECT 1 FROM webhook_inbox WHERE status = 'pending'")).length === 0, "worker recovery");
  console.log(JSON.stringify({
    step: "worker started and caught up",
    afterMs: ms,
    inbox: await q("SELECT event_id, status, outcome, attempts FROM webhook_inbox ORDER BY event_id"),
    payment: (await q<{ status: string }>("SELECT status FROM payment_intents"))[0]?.status,
    subscriberReceived: got,
    deliveries: await q("SELECT status, attempts, last_status FROM webhook_deliveries"),
  }));

  worker.kill("SIGTERM");
  const code = await new Promise((r) => worker.once("exit", (c) => r(c)));
  const lifecycle = workerLog.filter((l) => l.includes("shutdown") || l.includes("\"step\"")).slice(-4);
  console.log(JSON.stringify({ step: "worker SIGTERM", exitCode: code, lifecycle: lifecycle.map((l) => { try { const o = JSON.parse(l); return o.event ?? o; } catch { return l; } }) }));
  const leaks = workerLog.filter((l) => l.includes(subSecret) || l.includes("/eventhub") || l.includes(SECRET));
  console.log(JSON.stringify({ step: "worker log redaction", lines: workerLog.length, linesWithSecretOrPath: leaks.length }));
  sub.close();
} finally {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  await sleep(500);
  await pool.end();
}
