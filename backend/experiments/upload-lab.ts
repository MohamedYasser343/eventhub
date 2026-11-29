// Lecture 25 lab: a disposable CLI "client" for the direct multipart flow against a REAL API process.
//   npm run experiment:upload-lab [-- --mib 64 --concurrency 3 --stop-after 4]
// Everything is synthetic: a deterministic pseudo-random file, a throwaway organizer, a throwaway event.
// The client holds NO storage credentials: it only ever sees short-lived signed URLs returned by the API.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

const arg = (n: string, d: number) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const MIB = 1024 * 1024, SIZE = arg("mib", 64) * MIB, CONC = arg("concurrency", 3), STOP_AFTER = arg("stop-after", 4), PORT = 18083;
const base = `http://127.0.0.1:${PORT}/api/v1`;
const out: string[] = [];
const say = (s: string) => { out.push(s); console.log(s); };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function synthetic(size: number, seed: number): Buffer {
  const buf = Buffer.alloc(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i + 4 <= size; i += 4) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; buf.writeUInt32LE(x, i); }
  return buf;
}
const FILE = synthetic(SIZE, 2025);
const OTHER = synthetic(SIZE, 4242);

const api = spawn("npx", ["tsx", "src/server.ts"], { env: { ...process.env, PORT: String(PORT), SEED_DEMO_USERS: "0" }, stdio: "ignore", detached: true });
const stop = (p: ChildProcess) => { try { process.kill(-p.pid!, "SIGTERM"); } catch { /* gone */ } };
const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 2 });
const username = `lab_${randomBytes(4).toString("hex")}`, password = randomBytes(18).toString("base64url");
let token = "";
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text();
  return { status: res.status, json: t ? JSON.parse(t) : {} };
}
const proc = async (pid: number, file: string, field: string) => Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(await readFile(`/proc/${pid}/${file}`, "utf8"))?.[1] ?? 0);

try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/health/ready`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
  const pid = Number(await new Promise<string>((r) => { const p = spawn("sh", ["-c", `ss -ltnp 'sport = :${PORT}' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2`]); let o = ""; p.stdout.on("data", (d) => (o += d)); p.on("close", () => r(o.trim())); }));
  await fetch(`${base}/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
  await pool.query("UPDATE users SET role = 'organizer' WHERE username = $1", [username]);
  token = ((await (await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) })).json()) as { token: string }).token;
  const event = (await call("POST", "/events", { name: "Synthetic Lab Fest", seats: 5 })).json as { id: number };
  const io0 = { r: await proc(pid, "io", "rchar"), w: await proc(pid, "io", "wchar") };

  // 1. init: the API authorizes, persists intent and fixes the part plan; no bytes, no URLs yet
  const t0 = performance.now();
  const init = await call("POST", "/uploads/init", { eventId: event.id, kind: "lab", contentType: "application/octet-stream", size: SIZE, sha256: sha(FILE) });
  const plan = init.json.data;
  say(`1. init -> ${init.status}; asset ${plan.id}, ${plan.partCount} parts of ${plan.partSize / MIB} MiB (the plan is persisted server-side)`);

  // 2. send parts with BOUNDED concurrency; "crash" after STOP_AFTER confirmed parts
  const partBytes = (n: number) => FILE.subarray((n - 1) * plan.partSize, Math.min(SIZE, n * plan.partSize));
  async function sendParts(numbers: number[], limit: number, file = FILE, stopAfter = Infinity): Promise<{ partNumber: number; etag: string }[]> {
    const confirmed: { partNumber: number; etag: string }[] = [];
    const queue = [...numbers];
    let peak = 0, active = 0;
    await Promise.all(Array.from({ length: limit }, async () => {
      while (queue.length > 0 && confirmed.length < stopAfter) {
        const n = queue.shift()!;
        const signed = await call("POST", `/uploads/${plan.id}/parts`, { partNumbers: [n], sha256: sha(file), size: file.length });
        if (signed.status !== 200) throw new Error(`sign part ${n}: ${signed.status} ${JSON.stringify(signed.json)}`);
        active++; peak = Math.max(peak, active);
        const res = await fetch(signed.json.data.parts[0].url, { method: "PUT", body: file.subarray((n - 1) * plan.partSize, Math.min(SIZE, n * plan.partSize)) as never });
        active--;
        if (!res.ok) throw new Error(`part ${n}: ${res.status}`);
        confirmed.push({ partNumber: n, etag: res.headers.get("etag")! });
      }
    }));
    say(`   sent parts ${confirmed.map((p) => p.partNumber).sort((a, b) => a - b).join(",")} (peak ${peak} in flight, limit ${limit})`);
    return confirmed;
  }
  const all = Array.from({ length: plan.partCount }, (_, i) => i + 1);
  say(`2. uploading with ${CONC} concurrent parts; the client "crashes" once ${STOP_AFTER} parts are confirmed (parts already in flight still land)`);
  await sendParts(all, CONC, FILE, STOP_AFTER);

  // 3. "new process": nothing in memory but the asset id and the local file. Ask the server what storage really holds.
  const st = (await call("GET", `/uploads/${plan.id}`)).json.data;
  say(`3. resume: server says uploaded=[${st.uploadedParts.map((p: any) => p.partNumber)}] missing=[${st.missingParts}]`);

  // 4. a DIFFERENT file must not be spliced in
  const wrongFile = await call("POST", `/uploads/${plan.id}/parts`, { partNumbers: [st.missingParts[0]], sha256: sha(OTHER), size: OTHER.length });
  say(`4. different file on resume -> ${wrongFile.status} ${wrongFile.json.code}`);

  // 5. only the missing parts are sent
  const missingNow: number[] = st.missingParts;
  const known = st.uploadedParts.map((p: any) => ({ partNumber: p.partNumber, etag: p.etag }));
  const sentBytes = missingNow.reduce((n, p) => n + partBytes(p).length, 0);
  say(`5. sending ONLY the ${missingNow.length} missing parts (${(sentBytes / MIB).toFixed(0)} of ${(SIZE / MIB).toFixed(0)} MiB)`);
  const rest = await sendParts(missingNow, CONC);

  // 6. finalize: a wrong ETag is rejected without burning the upload; then the real list completes
  const parts = [...known, ...rest].sort((a, b) => a.partNumber - b.partNumber);
  const bad = parts.map((p, i) => (i === 0 ? { ...p, etag: '"00000000000000000000000000000000"' } : p));
  const wrong = await call("POST", `/uploads/${plan.id}/complete`, { parts: bad });
  say(`6. complete with a wrong ETag -> ${wrong.status} ${wrong.json.code}`);
  const t1 = performance.now();
  const fin = await call("POST", `/uploads/${plan.id}/complete`, { parts });
  say(`   complete -> ${fin.status} ${fin.json.data?.status}; server-verified sha256 ${fin.json.data?.sha256 === sha(FILE) ? "matches" : "DIFFERS from"} the local file (finalize took ${Math.round(performance.now() - t1)} ms)`);
  const io1 = { r: await proc(pid, "io", "rchar"), w: await proc(pid, "io", "wchar") };
  const hwm = await proc(pid, "status", "VmHWM");
  const total = (performance.now() - t0) / 1000;

  // 7. private download and ranges
  const dl = (await call("GET", `/assets/${plan.id}/download`)).json.data;
  const whole = Buffer.from(await (await fetch(dl.url)).arrayBuffer());
  say(`7. signed GET -> ${whole.length} bytes, sha256 ${sha(whole) === sha(FILE) ? "IDENTICAL" : "DIFFERENT"} (url valid until ${dl.expiresAt})`);
  const r206 = await fetch(dl.url, { headers: { Range: "bytes=1000-1999" } });
  const b206 = Buffer.from(await r206.arrayBuffer());
  say(`   Range 1000-1999 -> ${r206.status} ${r206.headers.get("content-range")} ${b206.equals(FILE.subarray(1000, 2000)) ? "bytes match" : "BYTES DIFFER"}`);
  const r416 = await fetch(dl.url, { headers: { Range: `bytes=${SIZE + 10}-` } });
  say(`   Range past the end -> ${r416.status} content-range=${r416.headers.get("content-range")}`);
  await call("DELETE", `/uploads/${plan.id}`);

  say(`\nAPI process cost of moving ${SIZE / MIB} MiB: read ${((io1.r - io0.r) / MIB).toFixed(1)} MiB, wrote ${((io1.w - io0.w) / MIB).toFixed(1)} MiB (rchar/wchar incl. sockets; the read is the finalize verification, the write is JSON), peak RSS ${(hwm / 1024).toFixed(0)} MiB, ${total.toFixed(1)} s end to end including the simulated crash`);
  say(`client output contains the storage secret key: ${out.join("\n").includes(process.env["S3_SECRET_KEY"] ?? "\0nope") ? "YES (bug)" : "no"}`);
  await pool.query("DELETE FROM events WHERE id = $1", [event.id]);
} finally {
  stop(api);
  await pool.query("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = $1)", [username]).catch(() => undefined);
  await pool.query("DELETE FROM users WHERE username = $1", [username]).catch(() => undefined);
  await pool.end();
}
