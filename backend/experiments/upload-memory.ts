// Lectures 24-25 experiment: what does an API process pay to move N concurrent uploads?
//   npm run experiment:upload-memory [-- --mib 64 --concurrency 8]
// Three disposable servers receive the SAME synthetic upload workload and the SAME bounded sample of their own
// /proc counters (no product route is involved):
//   buffer  : read the whole request body into memory, then PutObject(Buffer)        (the naive baseline)
//   stream  : request -> hashing/inspecting Transform -> PutObject(stream)           (lecture 24, bounded)
//   direct  : the API hands out a presigned PUT, the client sends bytes to storage, then the API READS the object back
//             to verify it (what lecture 25's finalize does): validation traffic is included, not hidden
// Numbers come from this machine, this run; they are evidence about shape, not a benchmark of any provider.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { parseStorageConfig } from "../src/config.ts";
import { S3ObjectStore } from "../src/storage/object-store.ts";
import { inspectingStream } from "../src/modules/assets/image.ts";

const arg = (name: string, d: number) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const MIB = arg("mib", 64), N = arg("concurrency", 8), PORT = arg("port", 18090);
const mode = process.env["UPLOAD_MODE"];

// ---------------------------------------------------------------- child: the disposable server
if (mode) {
  const cfg = parseStorageConfig(process.env)!;
  const store = new S3ObjectStore(cfg);
  createServer(async (req, res) => {
    const key = `bench/${randomUUID()}.bin`;
    try {
      if (mode === "buffer") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const all = Buffer.concat(chunks);
        await store.put(key, all, { contentLength: all.length, contentType: "application/octet-stream" });
      } else if (mode === "stream") {
        const insp = inspectingStream(10 * 1024 ** 3);
        const piped = pipeline(req, insp.stream);
        await Promise.all([store.put(key, insp.stream, { contentLength: Number(req.headers["content-length"]), contentType: "application/octet-stream" }), piped]);
      } else if (mode === "direct") {
        for await (const _ of req) { /* control-plane requests carry no payload */ }
        const asked = new URL(req.url ?? "/", "http://x").searchParams.get("verify");
        if (asked) {
          // What finalize does in lecture 25: READ the stored object back (hash it, fixed memory) and delete it. Read-only traffic.
          const obj = await store.get(asked);
          const insp = inspectingStream(10 * 1024 ** 3);
          await pipeline(obj!.body, insp.stream, async (src) => { for await (const _c of src) { /* drain */ } });
          await store.delete(asked);
          res.writeHead(200).end();
          return;
        }
        const url = await getSignedUrl(store.client, new PutObjectCommand({ Bucket: cfg.bucket, Key: key }), { expiresIn: 300 });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ url, key }));
        return;
      }
      await store.delete(key);
      res.writeHead(201).end();
    } catch {
      res.writeHead(500).end();
    }
  }).listen(PORT, "127.0.0.1", () => console.log("ready"));
} else {
  // ------------------------------------------------------------ parent: drive and measure
  const cfg = parseStorageConfig(process.env)!;
  const store = new S3ObjectStore(cfg);
  await store.ensureBucket();
  const SIZE = MIB * 1024 * 1024;
  const body = () => Readable.toWeb(Readable.from((async function* () { const c = Buffer.alloc(256 * 1024, 7); for (let i = 0; i < SIZE / c.length; i++) yield c; })()));
  const kb = async (pid: number, file: string, field: string): Promise<number> => {
    const m = new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(await readFile(`/proc/${pid}/${file}`, "utf8"));
    return m ? Number(m[1]) : 0;
  };
  const rows: string[] = [];
  for (const m of ["buffer", "stream", "direct"] as const) {
    const child = spawn("npx", ["tsx", "experiments/upload-memory.ts", "--port", String(PORT), "--mib", String(MIB)], { env: { ...process.env, UPLOAD_MODE: m }, stdio: ["ignore", "pipe", "inherit"], detached: true });
    await new Promise<void>((r) => child.stdout!.on("data", (d: Buffer) => { if (String(d).includes("ready")) r(); }));
    // the real server is the grandchild (npx -> tsx -> node): find the listener's pid
    const pid = Number((await new Promise<string>((r) => { const p = spawn("sh", ["-c", `ss -ltnp 'sport = :${PORT}' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2`]); let o = ""; p.stdout.on("data", (d) => (o += d)); p.on("close", () => r(o.trim())); })));
    const idleRss = await kb(pid, "status", "VmRSS");
    const io = async (f: string) => kb(pid, "io", f);
    const rch0 = await io("rchar"), wch0 = await io("wchar");
    let peak = idleRss;
    const sampler = setInterval(() => void kb(pid, "status", "VmRSS").then((v) => { peak = Math.max(peak, v); }).catch(() => undefined), 25);
    const t0 = performance.now();
    let errors = 0;
    let clientBytes = 0;
    await Promise.all(Array.from({ length: N }, async () => {
      try {
        if (m === "direct") {
          const { url, key } = (await (await fetch(`http://127.0.0.1:${PORT}/`, { method: "POST" })).json()) as { url: string; key: string };
          const r = await fetch(url, { method: "PUT", body: body() as never, headers: { "Content-Length": String(SIZE) }, duplex: "half" } as RequestInit);
          const v = r.ok ? await fetch(`http://127.0.0.1:${PORT}/?verify=${encodeURIComponent(key)}`, { method: "POST" }) : r;
          if (!r.ok || !v.ok) errors++; else clientBytes += SIZE;
        } else {
          const r = await fetch(`http://127.0.0.1:${PORT}/`, { method: "PUT", body: body() as never, headers: { "Content-Length": String(SIZE) }, duplex: "half" } as RequestInit);
          if (r.status !== 201) errors++; else clientBytes += SIZE;
        }
      } catch { errors++; }
    }));
    const seconds = (performance.now() - t0) / 1000;
    clearInterval(sampler);
    const hwm = await kb(pid, "status", "VmHWM");
    const rIn = (await io("rchar")) - rch0, wOut = (await io("wchar")) - wch0;
    rows.push(`${m.padEnd(7)} | ${N} x ${MIB} MiB | ${seconds.toFixed(1).padStart(5)} s | ${(clientBytes / 1048576 / seconds).toFixed(0).padStart(5)} MiB/s | idle RSS ${(idleRss / 1024).toFixed(0).padStart(4)} MiB | peak RSS ${(Math.max(peak, hwm) / 1024).toFixed(0).padStart(5)} MiB | API read ${(rIn / 1048576).toFixed(1).padStart(7)} MiB | API wrote ${(wOut / 1048576).toFixed(1).padStart(7)} MiB | errors ${errors}`);
    console.log(rows.at(-1));
    try { process.kill(-child.pid!, "SIGTERM"); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  for await (const o of store.list("bench/")) await store.delete(o.key);
  store.client.destroy();
  console.log(`\nnode ${process.version}; ${N} concurrent uploads of ${MIB} MiB (${N * MIB} MiB total); loopback; RustFS in Docker; rchar/wchar are the API process's read()/write() byte counts (sockets included).`);
}
