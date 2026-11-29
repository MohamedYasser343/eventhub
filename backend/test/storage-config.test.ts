import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, parseStorageConfig } from "../src/config.ts";

const good = { S3_ENDPOINT: "http://127.0.0.1:56390", S3_ACCESS_KEY: "abcdef", S3_SECRET_KEY: "super-secret-value", S3_BUCKET: "eventhub-dev" };

test("storage config: absent endpoint = storage disabled (the app still boots)", () => {
  assert.equal(parseStorageConfig({}), undefined);
});

test("storage config: a complete valid set parses with documented defaults", () => {
  const c = parseStorageConfig(good)!;
  assert.equal(c.bucket, "eventhub-dev");
  assert.equal(c.coverMaxBytes, 5 * 1024 * 1024);
  assert.equal(c.connectTimeoutMs, 2000);
  assert.equal(c.region, "us-east-1");
});

test("storage config: problems name KEYS and never print values (the secret key is a value)", () => {
  for (const env of [{ ...good, S3_BUCKET: "UPPER_case" }, { ...good, S3_ENDPOINT: "ftp://x" }, { ...good, S3_SECRET_KEY: "short" }, { ...good, COVER_MAX_BYTES: "0" }, { ...good, S3_REQUEST_TIMEOUT_MS: "" }, { S3_ENDPOINT: good.S3_ENDPOINT }]) {
    assert.throws(() => parseStorageConfig(env), (e) => {
      assert.ok(e instanceof ConfigError);
      assert.doesNotMatch(e.message, /super-secret-value|short|UPPER_case/);
      return /S3_|COVER_/.test(e.message);
    });
  }
});

test("storage config (lecture 25): signed-URL lifetimes, quota and lab ceiling have safe defaults and bounds", () => {
  const c = parseStorageConfig(good)!;
  assert.deepEqual([c.uploadUrlTtlSeconds, c.downloadUrlTtlSeconds, c.uploadIntentTtlSeconds, c.uploadMaxActive, c.labMaxBytes], [300, 60, 3600, 5, 256 * 1024 * 1024]);
  for (const bad of [{ UPLOAD_URL_TTL_SECONDS: "0" }, { UPLOAD_URL_TTL_SECONDS: "99999" }, { DOWNLOAD_URL_TTL_SECONDS: "" }, { UPLOAD_MAX_ACTIVE: "0" }, { LAB_MAX_BYTES: "1" }, { UPLOAD_INTENT_TTL_SECONDS: "5" }]) {
    assert.throws(() => parseStorageConfig({ ...good, ...bad }), ConfigError, JSON.stringify(bad));
  }
});
