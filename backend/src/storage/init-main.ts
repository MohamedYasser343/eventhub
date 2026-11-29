// Operations entry point: create the bucket if missing. `npm run storage:init`
import { loadConfig, parseStorageConfig } from "../config.ts";
import { S3ObjectStore } from "./object-store.ts";

const cfg = loadConfig((env) => parseStorageConfig(env));
if (!cfg) {
  console.error("S3_ENDPOINT is not set; nothing to initialise.");
  process.exit(1);
}
const store = new S3ObjectStore(cfg);
await store.ensureBucket();
console.log(`bucket ready: ${cfg.bucket}`);
store.client.destroy();
