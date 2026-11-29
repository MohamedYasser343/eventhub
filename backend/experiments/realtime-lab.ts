// Lecture 26 lab: two real API processes, one PostgreSQL, one Redis. Measures SSE live inventory against a
// matched polling workload. Run:  npm run experiment:realtime -- [clients=500] [bookings=20]
// Safety: loaded with test/setup.ts, so it can only ever touch the *_test database and TEST_REDIS_URL.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { auth } from "../src/server.ts";
import { pool } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { resetEvents } from "../test/db.ts";

const CLIENTS = Number(process.argv[2] ?? 500);
const BOOKINGS = Number(process.argv[3] ?? 20);
const BOOK_GAP_MS = 250;
const IDLE_MS = 5_000;
const POLL_MS = 1_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]! : NaN);

interface Child { proc: ChildProcess; port: number; pid: number }
async function startApi(port: number): Promise<Child> {
  const proc = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), SSE_MAX_STREAMS_PER_ADDRESS: "100000", SSE_MAX_STREAMS: "100000", INVENTORY_REFRESH_MS: "15000" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise<void>((res, rej) => {
    proc.stdout!.on("data", (d: Buffer) => d.toString().includes("listening") && res());
    proc.on("exit", () => rej(new Error("api exited")));
    setTimeout(() => rej(new Error("api start timeout")), 20_000);
  });
  return { proc, port, pid: proc.pid! };
}
const rssMb = (pid: number) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
const fds = (pid: number) => readdirSync(`/proc/${pid}/fd`).length;
const cpuSec = (pid: number) => {
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
  return (Number(f[11]) + Number(f[12])) / 100; // utime + stime in clock ticks (100 Hz)
};
const snap = (cs: Child[]) => cs.map((c) => ({ rssMb: rssMb(c.pid), fds: fds(c.pid), cpu: cpuSec(c.pid) }));

async function book(child: Child, token: string): Promise<number> {
  const t = performance.now();
  const r = await fetch(`http://127.0.0.1:${child.port}/api/v1/events/1/bookings`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (r.status !== 201) throw new Error(`booking failed ${r.status}`);
  return t;
}

async function sseRun(cs: Child[], token: string) {
  const seen: { version: number; seats: number; at: number }[][] = [];
  const reqs: http.ClientRequest[] = [];
  let errors = 0;
  for (let i = 0; i < CLIENTS; i++) {
    const c = cs[i % cs.length]!;
    const log: { version: number; seats: number; at: number }[] = [];
    seen.push(log);
    const req = http.get({ host: "127.0.0.1", port: c.port, path: "/api/v1/events/1/stream", agent: false }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        for (const m of d.matchAll(/data: (\{.*\})/g)) {
          const j = JSON.parse(m[1]!) as { version: number; availableTickets: number };
          log.push({ version: j.version, seats: j.availableTickets, at: performance.now() });
        }
      });
    });
    req.on("error", () => errors++);
    reqs.push(req);
  }
  const t0 = Date.now();
  while (seen.some((l) => l.length === 0) && Date.now() - t0 < 20_000) await sleep(50);
  const connected = seen.filter((l) => l.length > 0).length;
  const base = snap(cs);
  await sleep(IDLE_MS);
  const idle = snap(cs);
  const sends: number[] = [];
  for (let k = 0; k < BOOKINGS; k++) {
    sends.push(await book(cs[k % cs.length]!, token)); // alternate: the booking often lands on the OTHER instance
    await sleep(BOOK_GAP_MS);
  }
  await sleep(1_000);
  const after = snap(cs);
  const lat: number[] = [];
  let converged = 0;
  const startVersion = seen[0]![0]!.version;
  for (const log of seen) {
    for (let k = 0; k < BOOKINGS; k++) {
      const hit = log.find((e) => e.version === startVersion + k + 1);
      if (hit) lat.push(hit.at - sends[k]!);
    }
    if (log.at(-1)!.version === startVersion + BOOKINGS) converged++;
  }
  reqs.forEach((r) => r.destroy());
  return { connected, errors, converged, base, idle, after, lat, expected: CLIENTS * BOOKINGS };
}

async function pollRun(cs: Child[], token: string) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: CLIENTS });
  const polls: { at: number; seats: number }[][] = Array.from({ length: CLIENTS }, () => []);
  let requests = 0;
  let errors = 0;
  let stop = false;
  const one = (i: number) =>
    new Promise<void>((res) => {
      http.get({ host: "127.0.0.1", port: cs[i % cs.length]!.port, path: "/api/v1/events/1", agent }, (r) => {
        let b = "";
        r.setEncoding("utf8");
        r.on("data", (d: string) => (b += d));
        r.on("end", () => {
          requests++;
          try { polls[i]!.push({ at: performance.now(), seats: (JSON.parse(b) as { seats: number }).seats }); } catch { errors++; }
          res();
        });
      }).on("error", () => { errors++; res(); });
    });
  const loops = Array.from({ length: CLIENTS }, async (_, i) => {
    await sleep(Math.random() * POLL_MS); // de-synchronised start (no thundering herd)
    while (!stop) { await one(i); await sleep(POLL_MS); }
  });
  await sleep(1_500);
  const before0 = requests;
  const base = snap(cs);
  await sleep(IDLE_MS);
  const idle = snap(cs);
  const idleRequests = requests - before0;
  const startSeats = polls[0]!.at(-1)!.seats;
  const sends: number[] = [];
  for (let k = 0; k < BOOKINGS; k++) {
    sends.push(await book(cs[k % cs.length]!, token));
    await sleep(BOOK_GAP_MS);
  }
  await sleep(POLL_MS + 500);
  const after = snap(cs);
  stop = true;
  await Promise.all(loops);
  agent.destroy();
  const lat: number[] = [];
  for (const log of polls) for (let k = 0; k < BOOKINGS; k++) {
    const hit = log.find((p) => p.seats <= startSeats - (k + 1));
    if (hit) lat.push(hit.at - sends[k]!);
  }
  return { requests, idleRequests, errors, base, idle, after, lat };
}

const sum = (a: { cpu: number }[]) => a.reduce((s, x) => s + x.cpu, 0);
const f1 = (n: number) => Math.round(n * 10) / 10;

await migrate(pool);
await resetEvents([{ id: 1, name: "Lab", seats: 100_000 }]);
const u = await pool.query<{ id: number }>("INSERT INTO users (username, role, password_hash) VALUES ('rt_lab', 'attendee', 'x') ON CONFLICT (lower(username)) DO UPDATE SET username = users.username RETURNING id");
const token = (await auth.createSession(u.rows[0]!.id)).token;
const cs = [await startApi(38_101), await startApi(38_102)];
try {
  console.log(`environment: node ${process.version}, ${process.platform}, 2 API processes, ${CLIENTS} clients, ${BOOKINGS} bookings @ ${BOOK_GAP_MS} ms, idle ${IDLE_MS} ms`);
  const sse = await sseRun(cs, token);
  await sleep(1_000);
  const poll = await pollRun(cs, token);
  const idleCpu = (r: { base: { cpu: number }[]; idle: { cpu: number }[] }) => sum(r.idle) - sum(r.base);
  console.log(JSON.stringify({
    sse: {
      connectedClients: sse.connected, clientErrors: sse.errors, clientsConvergedToFinalState: sse.converged,
      notificationsDelivered: sse.lat.length, notificationsExpected: sse.expected,
      latencyMsFromPostSentP50P95Max: [f1(pct(sse.lat, 50)), f1(pct(sse.lat, 95)), f1(Math.max(...sse.lat))],
      serverRssMbAfterConnect: sse.base.map((s) => f1(s.rssMb)), serverFdsAfterConnect: sse.base.map((s) => s.fds),
      idleCpuSecondsBothServers: f1(idleCpu(sse) * 100) / 100, idleHttpRequests: 0,
    },
    polling: {
      intervalMs: POLL_MS, totalRequests: poll.requests, requestsDuringIdleWindow: poll.idleRequests, errors: poll.errors,
      latencyMsFromPostSentP50P95Max: [f1(pct(poll.lat, 50)), f1(pct(poll.lat, 95)), f1(Math.max(...poll.lat))],
      serverRssMb: poll.base.map((s) => f1(s.rssMb)), serverFds: poll.base.map((s) => s.fds),
      idleCpuSecondsBothServers: f1(idleCpu(poll) * 100) / 100,
    },
  }, null, 2));
} finally {
  cs.forEach((c) => c.proc.kill("SIGTERM"));
  await sleep(500);
  await pool.end().catch(() => {});
  process.exit(0);
}
