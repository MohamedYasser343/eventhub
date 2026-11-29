// Lecture 26 lab: Redis outage on two real API processes. Needs permission to `docker stop/start eventhub-redis`
// (this project's own local container; the cache is disposable, the queue Redis is a different container).
// Run: npm run experiment:realtime-outage
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import http from "node:http";
import { auth } from "../src/server.ts";
import { pool } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { resetEvents } from "../test/db.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REFRESH_MS = 1_000;
const t0 = Date.now();
const say = (s: string) => console.log(`+${String(Date.now() - t0).padStart(5)} ms  ${s}`);

interface Api { proc: ChildProcess; port: number; lines: string[] }
async function start(port: number): Promise<Api> {
  const lines: string[] = [];
  const proc = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), INVENTORY_REFRESH_MS: String(REFRESH_MS), LOG_REQUESTS: "1", LOG_LEVEL: "info" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise<void>((res) => proc.stdout!.on("data", (d: Buffer) => { for (const l of d.toString().split("\n")) { if (l.includes("listening")) res(); if (l.includes('"event":"realtime.')) lines.push(l); } }));
  return { proc, port, lines };
}
function watch(port: number, label: string) {
  const state = { seats: -1, version: -1 };
  http.get({ host: "127.0.0.1", port, path: "/api/v1/events/1/stream", agent: false }, (res) => {
    res.setEncoding("utf8");
    res.on("data", (d: string) => {
      for (const m of d.matchAll(/data: (\{.*\})/g)) {
        const j = JSON.parse(m[1]!) as { availableTickets: number; version: number };
        state.seats = j.availableTickets; state.version = j.version;
        say(`${label} stream: seats=${j.availableTickets} version=${j.version}`);
      }
    });
  }).on("error", () => {});
  return state;
}
const book = async (a: Api, token: string) => {
  const r = await fetch(`http://127.0.0.1:${a.port}/api/v1/events/1/bookings`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  say(`POST booking via ${a.port} -> HTTP ${r.status}`);
  return r.status;
};
const docker = (...a: string[]) => execFileSync("docker", a, { stdio: "pipe" });

await migrate(pool);
await resetEvents([{ id: 1, name: "Outage lab", seats: 10 }]);
const u = await pool.query<{ id: number }>("INSERT INTO users (username, role, password_hash) VALUES ('rt_outage', 'attendee', 'x') ON CONFLICT (lower(username)) DO UPDATE SET username = users.username RETURNING id");
const token = (await auth.createSession(u.rows[0]!.id)).token;
const [A, B] = [await start(38_201), await start(38_202)];
try {
  const sa = watch(A.port, "A");
  const sb = watch(B.port, "B");
  await sleep(1_500);
  say("healthy: booking through A");
  await book(A, token);
  await sleep(300);
  say(`B converged without waiting for the refresh timer? ${sb.version === 1}`);
  say("== stopping Redis ==");
  docker("stop", "eventhub-redis");
  await sleep(500);
  const tOut = Date.now();
  await book(A, token); // must still succeed (the database is the truth); B's subscription is down, only A's local clients hear it
  say(`after a booking on A with Redis down: A.version=${sa.version} B.version=${sb.version} (B cannot be told)`);
  const tB = Date.now();
  await book(B, token);
  say(`after a booking on B with Redis down: A.version=${sa.version} B.version=${sb.version}`);
  while (sa.version < 3 && Date.now() - tB < 10_000) await sleep(20);
  say(`A converged to version ${sa.version} ${Date.now() - tB} ms after B's booking, Redis STILL down (refresh bound ${REFRESH_MS} ms)`);
  say("== starting Redis ==");
  docker("start", "eventhub-redis");
  await sleep(3_000);
  await book(B, token);
  await sleep(300);
  say(`after recovery: A=${sa.version}/${sa.seats} B=${sb.version}/${sb.seats}  (database: ${JSON.stringify((await pool.query("SELECT seats, seats_version FROM events WHERE id = 1")).rows[0])})`);
  say(`A realtime log events: ${A.lines.map((l) => JSON.parse(l).event).join(", ")}`);
  say(`B realtime log events: ${B.lines.map((l) => JSON.parse(l).event).join(", ")}`);
} finally {
  try { docker("start", "eventhub-redis"); } catch { /* already running */ }
  [A, B].forEach((a) => a.proc.kill("SIGTERM"));
  await sleep(500);
  await pool.end().catch(() => {});
  process.exit(0);
}
