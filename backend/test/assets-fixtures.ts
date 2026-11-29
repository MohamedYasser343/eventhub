import { objectStore } from "../src/server.ts";
import { S3ObjectStore } from "../src/storage/object-store.ts";
export { makeJpeg, makePng, makeWebp, sha256 } from "./assets-images.ts";

export const storageEnabled = process.env["S3_ENDPOINT"] !== undefined;
export const store = (): S3ObjectStore => {
  if (!(objectStore instanceof S3ObjectStore)) throw new Error("object storage is not configured");
  return objectStore;
};
/** Delete everything the application keeps under events/ in the TEST bucket (setup.ts guarantees its name ends -test). */
export async function clearStorage(): Promise<void> {
  const s = store();
  await s.ensureBucket();
  for await (const o of s.list("events/")) await s.delete(o.key);
}
export async function keysUnder(prefix = "events/"): Promise<string[]> {
  const out: string[] = [];
  for await (const o of store().list(prefix)) out.push(o.key);
  return out.sort();
}
