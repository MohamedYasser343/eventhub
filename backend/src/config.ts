// Lecture 17: ONE place that turns raw environment strings into a typed, validated snapshot.
//
// Precedence (highest first): real process environment > local .env file > defaults below.
// The .env file is loaded by Node itself (`--env-file-if-exists`, see package.json), which never
// overrides a variable that is already set, so this module only ever sees the merged result.
//
// Rules: absent => documented default (or "required" error); PRESENT BUT EMPTY or malformed =>
// error (never a silent fallback). Error messages name the KEY and the rule, never the value:
// values may carry passwords (connection URLs).

import { isIP } from "node:net";
import { LOG_LEVELS } from "./observability/logger.ts";
import type { LogLevel } from "./observability/logger.ts";

type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

// Collects every problem instead of stopping at the first one, so one restart fixes them all.
class Reader {
  readonly problems: string[] = [];
  constructor(private readonly env: Env) {}

  private raw(key: string): string | undefined {
    return this.env[key]; // undefined = absent; "" = supplied but empty (rejected by each parser)
  }
  private fail<T>(key: string, rule: string, fallback: T): T {
    this.problems.push(`${key} ${rule}`);
    return fallback;
  }

  string(key: string, fallback: string, ok: (v: string) => boolean, rule: string): string {
    const v = this.raw(key);
    if (v === undefined) return fallback;
    return v !== "" && ok(v) ? v : this.fail(key, rule, fallback);
  }
  optionalString(key: string, ok: (v: string) => boolean, rule: string): string | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    return v !== "" && ok(v) ? v : this.fail(key, rule, undefined);
  }
  requiredString(key: string, ok: (v: string) => boolean, rule: string): string {
    const v = this.raw(key);
    if (v === undefined) return this.fail(key, "is required", "");
    return v !== "" && ok(v) ? v : this.fail(key, rule, "");
  }
  int(key: string, fallback: number, min: number, max: number): number {
    return this.optInt(key, min, max) ?? fallback;
  }
  optInt(key: string, min: number, max: number): number | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    const n = /^\d+$/.test(v) ? Number(v) : NaN; // digits only: no "", " 5", "1e3", "-1", "0x10"
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : this.fail(key, `must be a whole number from ${min} to ${max}`, undefined);
  }
  // "true"/"false" only: the string "false" is truthy in JS, and typos must not silently enable things.
  bool(key: string, fallback: boolean): boolean {
    const v = this.raw(key);
    if (v === undefined) return fallback;
    if (v === "true") return true;
    if (v === "false") return false;
    return this.fail(key, "must be exactly true or false", fallback);
  }
  // Legacy switches kept from earlier lectures (LOG_REQUESTS=1, SEED_DEMO_USERS=1, ...).
  flag01(key: string): boolean {
    const v = this.raw(key);
    if (v === undefined || v === "0") return false;
    if (v === "1") return true;
    return this.fail(key, "must be 0 or 1", false);
  }
  oneOf<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
    const v = this.raw(key);
    if (v === undefined) return fallback;
    return (allowed as readonly string[]).includes(v) ? (v as T) : this.fail(key, `must be one of: ${allowed.join(", ")}`, fallback);
  }

  done<T>(value: T): T {
    if (this.problems.length > 0) throw new ConfigError(this.problems);
    return value;
  }
}

const urlWithScheme = (schemes: readonly string[]) => (v: string) => {
  try {
    return schemes.includes(new URL(v).protocol);
  } catch {
    return false;
  }
};
const isPostgresUrl = urlWithScheme(["postgres:", "postgresql:"]);
const isRedisUrl = urlWithScheme(["redis:", "rediss:"]);
const isHttpOrigin = (v: string) => {
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === v; // origin only: no path
  } catch {
    return false;
  }
};

export const APP_ENVS = ["development", "test", "production"] as const;
export type AppEnv = (typeof APP_ENVS)[number];

// ---------- database (API, worker, migrate, seed) ----------
export interface DatabaseConfig {
  databaseUrl: string;
  /** Lecture 22: per-PROCESS pool bound. Total possible connections = replicas x this (+ worker, admin, tests). */
  poolMax: number;
}
export function parseDatabaseConfig(env: Env): DatabaseConfig {
  const r = new Reader(env);
  const databaseUrl = r.requiredString("DATABASE_URL", isPostgresUrl, "must be a postgres:// or postgresql:// URL");
  const poolMax = r.int("DB_POOL_MAX", 10, 1, 100);
  return r.done({ databaseUrl, poolMax });
}

// ---------- cache (lecture 13) + its feature flag ----------
export interface CacheConfig {
  /** CACHE_ENABLED flag. false: no cache object, no Redis connection, REDIS_URL not even read. */
  enabled: boolean;
  /** undefined => no cache (same as before this lecture: unset REDIS_URL means "run without cache"). */
  redisUrl: string | undefined;
  ttlSeconds: number;
}
export function parseCacheConfig(env: Env): CacheConfig {
  const r = new Reader(env);
  const enabled = r.bool("CACHE_ENABLED", true);
  const ttlSeconds = r.int("CACHE_TTL_SECONDS", 60, 1, 86_400);
  // A disabled cache must not be blocked by a broken or missing endpoint.
  const redisUrl = enabled ? r.optionalString("REDIS_URL", isRedisUrl, "must be a redis:// or rediss:// URL") : undefined;
  return r.done({ enabled, redisUrl, ttlSeconds });
}

// ---------- real-time inventory streams (lecture 26) ----------
export interface RealtimeConfig {
  /** Authoritative re-read of every watched event, so a lost notification heals within this bound. */
  refreshMs: number;
  /** SSE comment heartbeat: keeps proxies from closing an idle stream and exposes dead peers. */
  heartbeatMs: number;
  /** A client that has not drained its socket for this long is disconnected (bounded memory). */
  stallTimeoutMs: number;
  maxStreams: number;
  maxStreamsPerAddress: number;
}
export function parseRealtimeConfig(env: Env): RealtimeConfig {
  const r = new Reader(env);
  return r.done({
    refreshMs: r.int("INVENTORY_REFRESH_MS", 15_000, 50, 3_600_000),
    heartbeatMs: r.int("SSE_HEARTBEAT_MS", 15_000, 50, 600_000),
    stallTimeoutMs: r.int("SSE_STALL_TIMEOUT_MS", 30_000, 50, 600_000),
    maxStreams: r.int("SSE_MAX_STREAMS", 1_000, 1, 1_000_000),
    maxStreamsPerAddress: r.int("SSE_MAX_STREAMS_PER_ADDRESS", 20, 1, 100_000),
  });
}

// ---------- HTTP server ----------
export interface ServerConfig {
  appEnv: AppEnv;
  /** Lecture 28 (factor VII): interface to bind. Default loopback (unchanged); containers set 0.0.0.0. */
  host: string;
  port: number;
  corsOrigin: string;
  logRequests: boolean;
  logLevel: LogLevel;
  seedDemoUsers: boolean;
  /** Lecture 19: whole-sequence hard deadline of the graceful shutdown. Keep it below the supervisor's grace period. */
  shutdownTimeoutMs: number;
  /** Lecture 19: how long the listener stays open (readiness already "draining") before it closes. 0 = off. */
  shutdownDrainDelayMs: number;
  /** Lecture 22: IP addresses of reverse proxies whose X-Forwarded-For may be believed. Empty (default) = never trust it. */
  trustedProxies: readonly string[];
}
const readShutdownTimeout = (r: Reader): number => r.int("SHUTDOWN_TIMEOUT_MS", 10_000, 1, 600_000);
export function parseServerConfig(env: Env): ServerConfig {
  const r = new Reader(env);
  const appEnv = r.oneOf("APP_ENV", APP_ENVS, "development");
  const port = r.int("PORT", 8080, 1, 65_535);
  const host = r.string("HOST", "127.0.0.1", (v) => isIP(v) !== 0, "must be an IP address such as 127.0.0.1 or 0.0.0.0");
  const corsOrigin = r.string("CORS_ORIGIN", "http://localhost:3000", isHttpOrigin, "must be an http(s) origin such as http://localhost:3000 (no path)");
  const logRequests = r.flag01("LOG_REQUESTS");
  const logLevel = r.oneOf("LOG_LEVEL", LOG_LEVELS, "info");
  const seedDemoUsers = r.flag01("SEED_DEMO_USERS");
  // Cross-field rule: demo users have generated passwords printed to stdout; never in production.
  if (appEnv === "production" && seedDemoUsers) r.problems.push("SEED_DEMO_USERS must be 0 when APP_ENV=production");
  const shutdownTimeoutMs = readShutdownTimeout(r);
  const shutdownDrainDelayMs = r.int("SHUTDOWN_DRAIN_DELAY_MS", 0, 0, 600_000);
  // Cross-field rule: the drain delay is spent INSIDE the deadline, so it must leave room for the real drain.
  if (shutdownDrainDelayMs >= shutdownTimeoutMs) r.problems.push("SHUTDOWN_DRAIN_DELAY_MS must be smaller than SHUTDOWN_TIMEOUT_MS");
  // Lecture 22: comma-separated literal IPs (no hostnames, no CIDR, at most 16). A proxy you list is trusted to set
  // X-Forwarded-For truthfully; any other peer's header is ignored (clientAddress in http/context.ts).
  const proxiesRaw = r.optionalString(
    "TRUSTED_PROXIES",
    (v) => {
      const parts = v.split(",").map((p) => p.trim());
      return parts.length <= 16 && parts.every((p) => isIP(p) !== 0);
    },
    "must be 1-16 comma-separated IP addresses (not hostnames)",
  );
  const trustedProxies = proxiesRaw ? proxiesRaw.split(",").map((p) => p.trim()) : [];
  return r.done({ appEnv, host, port, corsOrigin, logRequests, logLevel, seedDemoUsers, shutdownTimeoutMs, shutdownDrainDelayMs, trustedProxies });
}

// ---------- object storage (lectures 24-25) ----------
export interface StorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Bounded waits: a hung storage service must fail a request, not hold it forever. */
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  /** Lecture 24: largest accepted cover image. The owner approved 5 MiB as the exercise default. */
  coverMaxBytes: number;
  /** Lecture 25: how long a presigned upload URL stays valid. Short on purpose: it is a bearer capability. */
  uploadUrlTtlSeconds: number;
  downloadUrlTtlSeconds: number;
  /** Lecture 25: how long an unfinished direct/multipart upload may stay PENDING before reconciliation fails it. */
  uploadIntentTtlSeconds: number;
  /** Lecture 25: unfinished uploads one user may hold at once (a quota against abandoned-part storage abuse). */
  uploadMaxActive: number;
  /** Lecture 25: size ceiling of the synthetic multipart lab object (NOT the cover limit). */
  labMaxBytes: number;
}
// Storage is OPTIONAL: without S3_ENDPOINT the app runs and the file routes answer 503 "not configured".
// A SET endpoint makes the rest required; errors name keys, never values (the secret key is a value).
export function parseStorageConfig(env: Env): StorageConfig | undefined {
  if (env["S3_ENDPOINT"] === undefined) return undefined;
  const r = new Reader(env);
  const endpoint = r.requiredString("S3_ENDPOINT", urlWithScheme(["http:", "https:"]), "must be an http(s) URL");
  const cfg: StorageConfig = {
    endpoint,
    region: r.string("S3_REGION", "us-east-1", (v) => /^[a-z0-9-]{2,32}$/.test(v), "must be a region name such as us-east-1"),
    accessKeyId: r.requiredString("S3_ACCESS_KEY", (v) => v.length >= 3 && v.length <= 128 && /^[\x21-\x7e]+$/.test(v), "must be 3-128 printable characters"),
    secretAccessKey: r.requiredString("S3_SECRET_KEY", (v) => v.length >= 8 && v.length <= 256 && /^[\x21-\x7e]+$/.test(v), "must be 8-256 printable characters"),
    bucket: r.requiredString("S3_BUCKET", (v) => /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v), "must be a valid bucket name (3-63 chars of a-z 0-9 . -)"),
    connectTimeoutMs: r.int("S3_CONNECT_TIMEOUT_MS", 2_000, 100, 60_000),
    requestTimeoutMs: r.int("S3_REQUEST_TIMEOUT_MS", 15_000, 100, 600_000),
    coverMaxBytes: r.int("COVER_MAX_BYTES", 5 * 1024 * 1024, 1_024, 50 * 1024 * 1024),
    uploadUrlTtlSeconds: r.int("UPLOAD_URL_TTL_SECONDS", 300, 1, 3_600),
    downloadUrlTtlSeconds: r.int("DOWNLOAD_URL_TTL_SECONDS", 60, 1, 3_600),
    uploadIntentTtlSeconds: r.int("UPLOAD_INTENT_TTL_SECONDS", 3_600, 60, 86_400),
    uploadMaxActive: r.int("UPLOAD_MAX_ACTIVE", 5, 1, 100),
    labMaxBytes: r.int("LAB_MAX_BYTES", 256 * 1024 * 1024, 5 * 1024 * 1024, 1024 * 1024 * 1024),
  };
  return r.done(cfg);
}

// ---------- queue producer / worker (lecture 14; its OWN Redis, never the cache's) ----------
export interface QueueConfig {
  queueRedisUrl: string;
  queueName: string | undefined; // undefined => queue.ts default
  queuePrefix: string | undefined;
}
export interface WorkerConfig extends QueueConfig {
  mockAllowCrash: boolean;
  lockDurationMs: number | undefined;
  stalledIntervalMs: number | undefined;
  concurrency: number | undefined;
  logLevel: LogLevel;
  shutdownTimeoutMs: number;
}
const readQueue = (r: Reader): QueueConfig => ({
  queueRedisUrl: r.requiredString("QUEUE_REDIS_URL", isRedisUrl, "must be a redis:// or rediss:// URL"),
  queueName: r.optionalString("QUEUE_NAME", (v) => /^[A-Za-z0-9._-]{1,100}$/.test(v), "must be 1-100 characters of A-Z a-z 0-9 . _ -"),
  queuePrefix: r.optionalString("QUEUE_PREFIX", (v) => /^[A-Za-z0-9._-]{1,100}$/.test(v), "must be 1-100 characters of A-Z a-z 0-9 . _ -"),
});
export function parseQueueConfig(env: Env): QueueConfig {
  const r = new Reader(env);
  return r.done(readQueue(r));
}
export function parseWorkerConfig(env: Env): WorkerConfig {
  const r = new Reader(env);
  const queue = readQueue(r);
  const cfg: WorkerConfig = {
    ...queue,
    mockAllowCrash: r.flag01("MOCK_ALLOW_CRASH"),
    lockDurationMs: r.optInt("WORKER_LOCK_MS", 1, 3_600_000),
    stalledIntervalMs: r.optInt("WORKER_STALLED_MS", 1, 3_600_000),
    concurrency: r.optInt("WORKER_CONCURRENCY", 1, 1_000),
    logLevel: r.oneOf("LOG_LEVEL", LOG_LEVELS, "info"),
    shutdownTimeoutMs: readShutdownTimeout(r),
  };
  return r.done(cfg);
}

// ---------- webhooks (lecture 30; MOCK payment provider only) ----------
export interface WebhookConfig {
  /** Current receiver secret first, then the previous one during a rotation window. Empty = receiver answers 503. */
  mockPaySecrets: string[];
  /** Accepted clock difference, both directions, between the signed timestamp and now. */
  toleranceSec: number;
  /** FIXTURE ONLY: allow http:// and loopback subscriber URLs (local mock subscribers). Refused in production. */
  allowLoopbackHttp: boolean;
  pollMs: number;
  deliveryTimeoutMs: number;
  maxAttempts: number;
  logLevel: LogLevel;
  shutdownTimeoutMs: number;
}
const isWebhookSecret = (v: string) => v.length >= 32 && v.length <= 128 && /^[\x21-\x7e]+$/.test(v);
export function parseWebhookConfig(env: Env): WebhookConfig {
  const r = new Reader(env);
  const appEnv = r.oneOf("APP_ENV", APP_ENVS, "development");
  const current = r.optionalString("MOCKPAY_WEBHOOK_SECRET", isWebhookSecret, "must be 32-128 printable characters");
  const previous = r.optionalString("MOCKPAY_WEBHOOK_SECRET_PREVIOUS", isWebhookSecret, "must be 32-128 printable characters");
  if (previous !== undefined && current === undefined) r.problems.push("MOCKPAY_WEBHOOK_SECRET_PREVIOUS requires MOCKPAY_WEBHOOK_SECRET");
  const allowLoopbackHttp = r.flag01("WEBHOOK_ALLOW_LOOPBACK_HTTP");
  if (appEnv === "production" && allowLoopbackHttp) r.problems.push("WEBHOOK_ALLOW_LOOPBACK_HTTP must be 0 when APP_ENV=production");
  return r.done({
    mockPaySecrets: [current, previous].filter((s): s is string => s !== undefined),
    toleranceSec: r.int("WEBHOOK_TOLERANCE_SECONDS", 300, 30, 900),
    allowLoopbackHttp,
    pollMs: r.int("WEBHOOK_POLL_MS", 1_000, 50, 60_000),
    deliveryTimeoutMs: r.int("WEBHOOK_DELIVERY_TIMEOUT_MS", 5_000, 100, 30_000),
    maxAttempts: r.int("WEBHOOK_MAX_ATTEMPTS", 6, 1, 20),
    logLevel: r.oneOf("LOG_LEVEL", LOG_LEVELS, "info"),
    shutdownTimeoutMs: readShutdownTimeout(r),
  });
}

// Entry-point helper: on invalid configuration print the key-level problems (no values) and exit 1
// BEFORE anything listens or consumes jobs. Library code uses the parse* functions and gets a throw.
export function loadConfig<T>(parse: (env: Env) => T, env: Env = process.env): T {
  try {
    return parse(env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`${err.message}\nSee backend/.env.example. Exiting.`);
      process.exit(1);
    }
    throw err;
  }
}
