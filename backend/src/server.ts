import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { parseQuery, Router } from "./router.ts";
import type { Query, Registrar } from "./router.ts";
import { AuthService, ticketsByUser } from "./auth.ts";
import { pool } from "./db/pool.ts";
import { cache, cacheTtlSeconds } from "./cache.ts";
import { loadConfig, parseCacheConfig, parseRealtimeConfig, parseServerConfig, parseStorageConfig, parseWebhookConfig } from "./config.ts";
import { seedDemo } from "./db/seed.ts";
import { PgUserRepository } from "./modules/auth/user-repository.ts";
import { PgWindowLimiter } from "./modules/auth/pg-limiter.ts";
import { PgSessionStore } from "./modules/auth/session-store.ts";
import { createProtect, forbidden, ignoredBodyHeaders, sendJson } from "./http/app.ts";
import type { AppHandler, RouteContext } from "./http/app.ts";
import { clientAddress, createRequestContext } from "./http/context.ts";
import { compose } from "./http/middleware.ts";
import { createErrorBoundary } from "./http/error-boundary.ts";
import { log, logSettings, logSink } from "./observability/logger.ts";
import { m, methodLabel, renderMetrics, SpanStatusCode, startRequestSpan, statusClass } from "./observability/otel.ts";
import { runInScope } from "./observability/scope.ts";
import { context } from "@opentelemetry/api";
import { createReadyHandler, liveHandler } from "./http/health.ts";
import { createShutdown, installSignalHandlers, lifecycleLog } from "./lifecycle/shutdown.ts";
import { forceCloseConnections, httpShutdownSteps } from "./lifecycle/http.ts";
import { flushSpans } from "./observability/otel.ts";
import type { Middleware } from "./http/middleware.ts";
import { createAuthController } from "./modules/auth/controller.ts";
import { AccountService } from "./modules/auth/service.ts";
import { createEventsController } from "./modules/events/controller.ts";
import { PgEventRepository } from "./modules/events/repository.ts";
import type { EventItem } from "./modules/events/repository.ts";
import { EventService } from "./modules/events/service.ts";
import { PublicEventCache } from "./modules/events/public-cache.ts";
import { createTicketsController } from "./modules/tickets/controller.ts";
import { InMemoryTicketRepository } from "./modules/tickets/repository.ts";
import { TicketService } from "./modules/tickets/service.ts";
import { createBookingsController } from "./modules/bookings/controller.ts";
import { PgBookingRepository } from "./modules/bookings/repository.ts";
import { BookingService } from "./modules/bookings/service.ts";
import { S3ObjectStore } from "./storage/object-store.ts";
import { PgAssetRepository } from "./modules/assets/repository.ts";
import { CoverService } from "./modules/assets/service.ts";
import { createCoversController } from "./modules/assets/controller.ts";
import { InventoryHub } from "./realtime/hub.ts";
import { PgInventorySource } from "./realtime/pg-source.ts";
import { RedisBroker } from "./realtime/redis-broker.ts";
import { createStreamController } from "./realtime/controller.ts";
import { UploadService } from "./modules/assets/uploads.ts";
import { createUploadsController } from "./modules/assets/uploads-controller.ts";
import { createMockPayReceiver } from "./modules/webhooks/receiver.ts";

export type { EventItem, RouteContext };
export { logSink }; // moved to observability/logger.ts in lecture 18; still importable from here


// Lecture 17: validated once, before anything is wired or listening.
const config = loadConfig(parseServerConfig);
logSettings.level = config.logLevel;
// One JSON line per event; null (the default, LOG_REQUESTS=0) disables output entirely.
if (config.logRequests) logSink.write = (line) => console.log(line);

// ---------- composition root ----------
// The only place where concrete classes are chosen and wired, by hand (no DI
// container). Dependencies point inward: controller -> service -> repository.
// Lecture 22: sessions AND rate-limit counters live in PostgreSQL, so every replica shares them.
// The clock is read through `auth.now` (injectable in tests), hence the closures.
export const auth: AuthService = new AuthService(new PgUserRepository(pool), new PgSessionStore(pool), {
  login: new PgWindowLimiter(pool, "login", () => auth.now()),
  address: new PgWindowLimiter(pool, "login-address", () => auth.now(), 20, 60_000),
  register: new PgWindowLimiter(pool, "register", () => auth.now(), 20, 60_000),
});
// Cache failures are logged as ids + operation only (never keys' values or the URL).
export const publicEventCache = new PublicEventCache(cache, cacheTtlSeconds, (what, id) =>
  log("warn", "cache.degraded", { cache: what, eventId: id }),
);
const eventService = new EventService(new PgEventRepository(pool), publicEventCache);
const ticketService = new TicketService(new InMemoryTicketRepository(ticketsByUser), eventService);
// Lecture 23: seats are decremented and the booking row written in one PostgreSQL transaction.
// Lecture 26: live seat counts. The broker uses the cache Redis (REDIS_URL) over its own two connections; with no
// Redis the hub still serves this process's clients (single-instance mode) and reconciles from PostgreSQL.
const realtimeConfig = loadConfig(parseRealtimeConfig);
const redisUrl = loadConfig(parseCacheConfig).redisUrl;
export const inventoryHub = new InventoryHub(new PgInventorySource(pool), redisUrl ? new RedisBroker(redisUrl) : undefined, {
  ...realtimeConfig,
  log: (level, event, fields) => log(level, event, fields),
});
const bookingsCtl = createBookingsController(new BookingService(new PgBookingRepository(pool), publicEventCache, inventoryHub));
// Lectures 24-25: file bytes live in S3-compatible object storage, never on this process's disk. Optional: without
// S3_ENDPOINT the app runs and the file routes answer 503. Credentials come from validated config only.
const storageConfig = loadConfig((env) => parseStorageConfig(env));
export const objectStore = storageConfig ? new S3ObjectStore(storageConfig) : undefined;
export const assetRepository = new PgAssetRepository(pool);
export const coverService = new CoverService(eventService, assetRepository, objectStore, storageConfig?.coverMaxBytes ?? 5 * 1024 * 1024);
const coversCtl = createCoversController(coverService);
// Lecture 25: direct uploads. The API signs and verifies; the bytes go straight to storage.
export const uploadService = new UploadService(eventService, assetRepository, objectStore, {
  coverMaxBytes: storageConfig?.coverMaxBytes ?? 5 * 1024 * 1024,
  labMaxBytes: storageConfig?.labMaxBytes ?? 256 * 1024 * 1024,
  uploadUrlTtlSeconds: storageConfig?.uploadUrlTtlSeconds ?? 300,
  downloadUrlTtlSeconds: storageConfig?.downloadUrlTtlSeconds ?? 60,
  intentTtlSeconds: storageConfig?.uploadIntentTtlSeconds ?? 3_600,
  maxActive: storageConfig?.uploadMaxActive ?? 5,
  leaseSeconds: 30,
});
const uploadsCtl = createUploadsController(uploadService);
// Lecture 30: signed callbacks from the MOCK payment provider are stored durably, then acknowledged. The
// worker (npm run webhooks:worker) applies them. Without MOCKPAY_WEBHOOK_SECRET the route answers 503.
const webhookConfig = loadConfig(parseWebhookConfig);
const mockPayReceiver = createMockPayReceiver({ pool, secrets: webhookConfig.mockPaySecrets, toleranceSec: webhookConfig.toleranceSec });
const accountService = new AccountService(auth);
const protect = createProtect(auth);
const eventsCtl = createEventsController(eventService);
const ticketsCtl = createTicketsController(ticketService);
const trustedProxies: ReadonlySet<string> = new Set(config.trustedProxies);
const streamCtl = createStreamController(inventoryHub, (req) => clientAddress(req, trustedProxies));
const authCtl = createAuthController(accountService, (req) => clientAddress(req, trustedProxies));

// Exactly one browser origin may read responses (CORS). Anything else gets no
// CORS headers, so the browser, not the server, blocks it.
const ALLOWED_ORIGIN = config.corsOrigin;

// Allow lists are no longer hard-coded: the router derives them from the routes
// registered for each path, so they cannot drift from what is really served.

function methodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: allow });
}

// Added to every response. The response depends on the Origin request header,
// so caches must be told (Vary). Only the one allowed origin gets ACAO, and
// only then may browser code read Location and ETag.
function applyCors(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("Vary", "Origin");
  if (req.headers.origin === ALLOWED_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Access-Control-Expose-Headers", "Location, ETag");
  }
}

// OPTIONS: 204 with Allow. A CORS preflight (Origin + Access-Control-Request-
// Method) from the allowed origin additionally gets the Access-Control-Allow-*
// headers, but only for a method this resource really supports. A disallowed
// origin still gets 204 + Allow and no ACAO, which the browser treats as denied.
function handleOptions(req: IncomingMessage, res: ServerResponse, allow: string): void {
  const headers: Record<string, string> = { Allow: allow };
  const requested = req.headers["access-control-request-method"];
  if (req.headers.origin !== undefined && requested !== undefined) {
    res.setHeader(
      "Vary",
      "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    );
    const supported = allow.split(",").map((m) => m.trim());
    if (
      req.headers.origin === ALLOWED_ORIGIN &&
      typeof requested === "string" &&
      supported.includes(requested)
    ) {
      headers["Access-Control-Allow-Methods"] = allow;
      // If-None-Match is not CORS-safelisted, so a conditional GET from the
      // browser is preflighted and must be approved explicitly.
      headers["Access-Control-Allow-Headers"] = "Content-Type, If-None-Match, Authorization";
      headers["Access-Control-Max-Age"] = "600";
    }
  }
  res.writeHead(204, headers);
  res.end();
}

// ---------- route table ----------

// Canonical id: positive decimal, no leading zeros. Declared as a constraint so
// a non-matching segment never reaches a handler.
const ID = { id: /^[1-9][0-9]*$/ };

const optionsHandler: AppHandler = (req, res, ctx) => handleOptions(req, res, ctx.allow);

// Booking is out of scope for now: the route exists, nothing happens.
function bookingStub(req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 501, { error: "Not Implemented", detail: "booking is a stub" }, ignoredBodyHeaders(req));
}

// The event routes of lecture 05. `v1` adds the lecture 06 extras; the legacy
// unversioned table stays exactly as lecture 05 clients know it.
function registerEventRoutes(r: Registrar<AppHandler>, v1: boolean): void {
  if (v1) {
    r.add("GET", "/events", eventsCtl.listV1);
    // Registered before "/events/:id" AND the id is constrained: two independent
    // protections against "search" being read as an id.
    r.add("GET", "/events/search", eventsCtl.searchV1);
    r.add("OPTIONS", "/events/search", optionsHandler);
  } else {
    r.add("GET", "/events", eventsCtl.listLegacy);
  }
  r.add("POST", "/events", protect(eventsCtl.create));
  r.add("OPTIONS", "/events", optionsHandler);

  r.add("GET", "/events/:id", eventsCtl.get, ID);
  r.add("PUT", "/events/:id", protect(eventsCtl.replace), ID);
  if (v1) r.add("PATCH", "/events/:id", protect(eventsCtl.patch), ID);
  r.add("DELETE", "/events/:id", protect(eventsCtl.remove), ID);
  r.add("OPTIONS", "/events/:id", optionsHandler, ID);

  if (v1) {
    r.add("GET", "/events/:id/tickets", ticketsCtl.forEvent, ID);
    r.add("OPTIONS", "/events/:id/tickets", optionsHandler, ID);
    r.add("POST", "/auth/register", authCtl.register);
    r.add("OPTIONS", "/auth/register", optionsHandler);
    r.add("POST", "/auth/login", authCtl.login);
    r.add("OPTIONS", "/auth/login", optionsHandler);
    r.add("POST", "/auth/logout", protect(authCtl.logout));
    r.add("OPTIONS", "/auth/logout", optionsHandler);
    r.add("GET", "/auth/me", protect(authCtl.me));
    r.add("OPTIONS", "/auth/me", optionsHandler);
    r.add("GET", "/me/tickets", protect(ticketsCtl.mine));
    r.add("OPTIONS", "/me/tickets", optionsHandler);
    r.add("GET", "/tickets/:id", protect(ticketsCtl.byId));
    r.add("OPTIONS", "/tickets/:id", optionsHandler);
    r.add("PUT", "/events/:id/cover", protect(coversCtl.put), ID);
    r.add("GET", "/events/:id/cover", coversCtl.get, ID);
    r.add("OPTIONS", "/events/:id/cover", optionsHandler, ID);
    r.add("POST", "/uploads/init", protect(uploadsCtl.init));
    r.add("OPTIONS", "/uploads/init", optionsHandler);
    r.add("POST", "/uploads/:id/parts", protect(uploadsCtl.parts), ID);
    r.add("OPTIONS", "/uploads/:id/parts", optionsHandler, ID);
    r.add("POST", "/uploads/:id/complete", protect(uploadsCtl.complete), ID);
    r.add("OPTIONS", "/uploads/:id/complete", optionsHandler, ID);
    r.add("GET", "/uploads/:id", protect(uploadsCtl.status), ID);
    r.add("DELETE", "/uploads/:id", protect(uploadsCtl.abort), ID);
    r.add("OPTIONS", "/uploads/:id", optionsHandler, ID);
    r.add("GET", "/assets/:id/download", protect(uploadsCtl.download), ID);
    r.add("OPTIONS", "/assets/:id/download", optionsHandler, ID);
    r.add("GET", "/events/:id/stream", streamCtl.stream, ID);
    r.add("OPTIONS", "/events/:id/stream", optionsHandler, ID);
    r.add("POST", "/events/:id/bookings", protect(bookingsCtl.create), ID);
    r.add("OPTIONS", "/events/:id/bookings", optionsHandler, ID);
    r.add("POST", "/webhooks/mockpay", mockPayReceiver); // authenticated by its HMAC signature, not a session
    r.add("POST", "/bookings", bookingStub);
    r.add("OPTIONS", "/bookings", optionsHandler);
  }
}

export const router = new Router<AppHandler>();
router.add("GET", "/health", (_req, res) => sendJson(res, 200, { status: "ok" }));
router.add("GET", "/health/live", liveHandler); // lecture 16: process answers
// Lecture 16: PostgreSQL reachable (bounded). Lecture 19: "draining" (503) once shutdown has started.
router.add("GET", "/health/ready", createReadyHandler(pool, undefined, () => shutdown?.draining ?? false));
// Lecture 18: operational metrics are not public (they reveal routes, volume and failure rates).
// Admin session required; there is deliberately no unauthenticated variant.
router.add(
  "GET",
  "/internal/metrics",
  protect((req, res, ctx) => {
    if (ctx.user.role !== "admin") return forbidden(req, res);
    return renderMetrics().then((body) => {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
      res.end(body);
    });
  }),
);
registerEventRoutes(router, false); // legacy, unversioned (kept for lecture 05 clients)
registerEventRoutes(router.group("/api/v1"), true); // "/api/v2" is not implemented: 404

// ---------- request pipeline (lecture 10) ----------
//
//   request -> [context + request id + log] -> [cors] -> [error boundary]
//           -> route match -> [route middleware, e.g. requireAuth] -> handler
//           -> service -> repository
//
// Global middleware runs for every request, including 404/405. Route middleware
// runs only for the matched route, so public routes stay public.

// Lecture 18: the root of every trace and the source of every request metric. It sits OUTSIDE the
// error boundary so that a 500/503 produced by the boundary is still measured and logged, and it
// finalizes exactly once whether the response finished or the client went away.
const observe: Middleware<RouteContext> = async (req, res, ctx, next) => {
  res.setHeader("X-Request-Id", ctx.requestId); // on every response, set before anything can reply
  // An incoming traceparent is untrusted: extractParent() accepts only a well-formed one.
  const method = methodLabel(req.method);
  const { span: root, ctx: traceCtx } = startRequestSpan(req.headers["traceparent"], method);
  m.httpActive.add(1);
  let finalized = false;
  const finalize = (aborted: boolean): void => {
    if (finalized) return;
    finalized = true;
    m.httpActive.add(-1);
    const durationMs = Date.now() - ctx.startedAt;
    const status = aborted ? 499 : res.statusCode; // 499 = client closed the request (nothing was sent)
    const route = ctx.route; // a template or "unmatched": never the raw URL
    m.httpDuration.record(durationMs / 1000, { "http.request.method": method, "http.route": route, "http.response.status_class": aborted ? "aborted" : statusClass(status) });
    root.updateName(`${method} ${route}`);
    root.setAttribute("http.route", route);
    root.setAttribute("http.response.status_code", status);
    if (status >= 500) root.setStatus({ code: SpanStatusCode.ERROR });
    // The completion record is written while the root span is still the active context.
    context.with(traceCtx, () => {
      // 5xx: error. 4xx (validation, auth, not-found) are EXPECTED outcomes of a working server: info.
      const level = status >= 500 ? "error" : aborted ? "warn" : "info";
      log(level, aborted ? "request.aborted" : "request.completed", {
        method: req.method,
        // pathname only: the query string may carry data and is never logged
        path: new URL(req.url?.startsWith("/") ? `http://x${req.url}` : "http://x/", "http://x").pathname,
        route,
        status,
        durationMs,
        userId: ctx.user?.id ?? null,
      });
    });
    root.end();
  };
  res.once("finish", () => finalize(false));
  res.once("close", () => finalize(!res.writableFinished));
  await context.with(traceCtx, () => runInScope({ requestId: ctx.requestId }, next));
};

const cors: Middleware<RouteContext> = async (req, res, _ctx, next) => {
  applyCors(req, res);
  await next();
};

// Lecture 16: see http/error-boundary.ts (500 for bugs, 503 when PostgreSQL is unreachable).
const errorBoundary = createErrorBoundary();

function dispatch(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> | void {
  // Origin-form targets start with "/". Parse them against a fixed host so a
  // leading "//" stays part of the path (404) instead of being read as a host,
  // which would make "//x/events" an extra URL for /events. Other forms, such
  // as absolute-form ("GET http://host/events"), still go through the parser.
  const target = req.url ?? "/";
  const url = new URL(
    target.startsWith("/") ? `http://localhost${target}` : target,
    "http://localhost",
  );

  const result = router.match(req.method ?? "GET", url.pathname);
  switch (result.kind) {
    case "match":
      ctx.params = result.params;
      ctx.query = parseQuery(url.searchParams);
      ctx.allow = result.allow;
      ctx.prefix = result.prefix;
      ctx.route = result.template;
      return result.handler(req, res, ctx);
    case "method-not-allowed":
      return methodNotAllowed(res, result.allow);
    case "bad-request":
      return sendJson(res, 400, { error: "Bad Request" });
    case "not-found":
      return sendJson(res, 404, { error: "Not Found" });
  }
}

const pipeline = compose<RouteContext>([observe, cors, errorBoundary], dispatch);

export const server = createServer((req, res) => {
  // Lecture 20: baseline hardening on EVERY response (also 503 drain, 204, metrics text). A JSON API
  // never needs to be sniffed as HTML or framed. No HSTS: this listener is plain HTTP on loopback;
  // HSTS belongs to the TLS-terminating deployment layer (ADR-019).
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  // Lecture 19: a request that arrives on an already-open keep-alive connection after draining
  // started is NOT admitted: 503 + close. (Requests accepted before the signal run to completion.)
  // /health/ready stays routed so the probe can report "draining" itself.
  if (shutdown?.draining && !req.url?.startsWith("/health/ready")) {
    res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1", Connection: "close" });
    res.end(JSON.stringify({ error: "Service Unavailable" }));
    return;
  }
  const ctx: RouteContext = {
    ...createRequestContext(req, res),
    params: {},
    query: Object.create(null) as Query,
    allow: "",
    prefix: "",
    route: "unmatched",
  };
  // errorBoundary handles handler errors; this catch is only a last resort.
  pipeline(req, res, ctx).catch(() => res.destroy());
});

// Lecture 19: only the entry-point process owns signals (tests import `server` and stop it themselves).
// Dependency order: stop admitting HTTP work and wait for in-flight requests FIRST, only then close what
// the handlers use (cache, then the PostgreSQL pool), flush telemetry last, then exit.
let shutdown: ReturnType<typeof createShutdown> | undefined;
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  shutdown = createShutdown({
    deadlineMs: config.shutdownTimeoutMs,
    log: lifecycleLog,
    exit: (code) => process.exit(code),
    onDeadline: () => forceCloseConnections(server),
    steps: [
      ...httpShutdownSteps(server, config.shutdownDrainDelayMs, { name: "streams-close", run: async () => inventoryHub.closeStreams() }),
      { name: "realtime-close", run: () => inventoryHub.close() },
      { name: "cache-close", run: async () => void (await cache.close?.()) },
      { name: "storage-close", run: async () => void objectStore?.client.destroy() }, // lecture 24: release the SDK's sockets
      { name: "postgres-pool-end", run: () => pool.end() },
      { name: "telemetry-flush", run: flushSpans },
    ],
  });
  // Registered before seeding/listening: a signal during startup still gets the full sequence.
  installSignalHandlers(shutdown);
  if (config.seedDemoUsers) await seedDemo(auth, pool); // same as `npm run seed`
  // Lecture 28 (factor VII): a port that cannot be bound is a startup error with a clear message and exit code 1,
  // not an unhandled 'error' event with a stack trace.
  server.once("error", (err: NodeJS.ErrnoException) => {
    console.error(`cannot listen on ${config.host}:${config.port}: ${err.code ?? err.message}`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    console.log(`EventHub listening on http://${config.host}:${config.port}`);
  });
}
