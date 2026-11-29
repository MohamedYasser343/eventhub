// Lecture 24 experiment: why the API must not keep uploaded files on its own disk.
//   npm run experiment:storage-multi        (needs PostgreSQL, object storage and backend/.env; synthetic data only)
// Part A reproduces the failure with a DISPOSABLE fixture (two tiny servers, each with its own directory).
// Part B runs TWO real API processes, uploads through one, reads through the other, replaces the uploader.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { makePng } from "../test/assets-images.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const png = makePng(64, 48, 40_000);
console.log(`synthetic cover: ${png.length} bytes, sha256 ${sha(png).slice(0, 16)}...`);

// ---------------- Part A: local disk, two "instances" ----------------
async function localDiskInstance(): Promise<{ url: string; close: () => Promise<void>; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "eventhub-instance-"));
  const server = createServer(async (req, res) => {
    const file = join(dir, "cover.bin");
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      await writeFile(file, Buffer.concat(chunks));
      res.writeHead(201).end();
    } else {
      const data = await readFile(file).catch(() => undefined);
      if (data) res.writeHead(200).end(data); else res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, dir, close: () => new Promise((r) => { server.close(() => r()); }) };
}
const a = await localDiskInstance();
const b = await localDiskInstance();
await fetch(a.url, { method: "PUT", body: png as never });
console.log(`A) local disk: PUT via instance 1 -> ${(await fetch(a.url)).status} from instance 1, ${(await fetch(b.url)).status} from instance 2`);
await a.close();
const replaced = await localDiskInstance(); // "container replaced": same code, fresh filesystem
console.log(`A) local disk: after replacing instance 1 -> ${(await fetch(replaced.url)).status} from the new instance (the file died with the old container)`);
await Promise.all([b.close(), replaced.close()]);
await Promise.all([a.dir, b.dir, replaced.dir].map((d) => rm(d, { recursive: true, force: true })));

// ---------------- Part B: two real API processes, one PostgreSQL, one object store ----------------
const env = { ...process.env, SEED_DEMO_USERS: "0", LOG_REQUESTS: "0" };
const spawnApi = (port: number): ChildProcess => spawn("npx", ["tsx", "src/server.ts"], { env: { ...env, PORT: String(port) }, stdio: "ignore", detached: true });
const stop = (p: ChildProcess) => { try { process.kill(-p.pid!, "SIGTERM"); } catch { /* already gone */ } };
async function waitReady(base: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/health/ready`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${base} did not become ready`);
}
const baseA = "http://127.0.0.1:18081", baseB = "http://127.0.0.1:18082";
let apiA = spawnApi(18081);
const apiB = spawnApi(18082);
const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 2 });
const username = `exp_${randomBytes(4).toString("hex")}`;
const password = randomBytes(18).toString("base64url");
try {
  await Promise.all([waitReady(baseA), waitReady(baseB)]);
  const json = { "Content-Type": "application/json" };
  await fetch(`${baseA}/api/v1/auth/register`, { method: "POST", headers: json, body: JSON.stringify({ username, password }) });
  await pool.query("UPDATE users SET role = 'organizer' WHERE username = $1", [username]);
  const { token } = (await (await fetch(`${baseA}/api/v1/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ username, password }) })).json()) as { token: string };
  const auth = { Authorization: `Bearer ${token}` };
  const event = (await (await fetch(`${baseA}/api/v1/events`, { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ name: "Synthetic Multi-Instance Fest", seats: 10 }) })).json()) as { id: number };
  const up = await fetch(`${baseA}/api/v1/events/${event.id}/cover`, { method: "PUT", headers: { ...auth, "Content-Type": "image/png" }, body: png as never });
  console.log(`B) upload through instance A: ${up.status}`);
  const read = async (label: string, base: string) => {
    const r = await fetch(`${base}/api/v1/events/${event.id}/cover`);
    const bytes = Buffer.from(await r.arrayBuffer());
    console.log(`B) read through ${label}: ${r.status}, ${bytes.length} bytes, sha256 ${sha(bytes) === sha(png) ? "IDENTICAL" : "DIFFERENT"}`);
  };
  await read("instance A", baseA);
  await read("instance B (never saw the upload)", baseB);
  stop(apiA);
  await new Promise((r) => setTimeout(r, 1500));
  apiA = spawnApi(18081);
  await waitReady(baseA);
  await read("instance A after it was killed and restarted", baseA);
  await pool.query("DELETE FROM events WHERE id = $1", [event.id]); // cascades the asset row; the object is an orphan on purpose
  console.log("B) cleanup: event deleted (its object is now an orphan: run `npm run storage:reconcile` with a grace period)");
} finally {
  stop(apiA);
  stop(apiB);
  await pool.query("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = $1)", [username]).catch(() => undefined);
  await pool.query("DELETE FROM users WHERE username = $1", [username]).catch(() => undefined);
  await pool.end();
}
