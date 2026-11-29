// Operations entry point: reclaim abandoned uploads and orphan objects. `npm run storage:reconcile`
// Safe to run repeatedly and while the API is serving uploads (see modules/assets/reconcile.ts).
import { loadConfig, parseStorageConfig } from "../config.ts";
import { pool } from "../db/pool.ts";
import { reconcileAssets } from "../modules/assets/reconcile.ts";
import { S3ObjectStore } from "./object-store.ts";

const cfg = loadConfig((env) => parseStorageConfig(env));
if (!cfg) {
  console.error("S3_ENDPOINT is not set; nothing to reconcile.");
  process.exit(1);
}
const store = new S3ObjectStore(cfg);
const report = await reconcileAssets(pool, store);
console.log(JSON.stringify(report));
store.client.destroy();
await pool.end();
