// Lecture 29: interactive documentation (Swagger UI) rendered from the SAME file the contract
// tests and the compat check read. Local use only; not part of the API process.
// usage: npm run api:docs  (then open http://127.0.0.1:4020)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const uiDir = createRequire(import.meta.url).resolve("swagger-ui-dist/package.json").replace(/package\.json$/, "");
const specFile = fileURLToPath(new URL("../../docs/api/openapi.yaml", import.meta.url));
const TYPES: Record<string, string> = { ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".html": "text/html" };
const page = `<!doctype html><meta charset="utf-8"><title>EventHub API</title>
<link rel="stylesheet" href="/ui/swagger-ui.css"><div id="ui"></div>
<script src="/ui/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: "/openapi.yaml", dom_id: "#ui" });</script>`;

createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/") return void res.writeHead(200, { "Content-Type": TYPES[".html"]! }).end(page);
  if (path === "/openapi.yaml") return void res.writeHead(200, { "Content-Type": "application/yaml" }).end(readFileSync(specFile));
  const m = /^\/ui\/(swagger-ui\.css|swagger-ui-bundle\.js)$/.exec(path); // allowlist: two files, no path traversal
  if (m) return void res.writeHead(200, { "Content-Type": TYPES[m[1]!.slice(m[1]!.lastIndexOf("."))]! }).end(readFileSync(join(uiDir, m[1]!)));
  res.writeHead(404).end();
}).listen(4020, "127.0.0.1", () => console.log("API docs: http://127.0.0.1:4020"));
