import { loadConfig, parseWebhookConfig } from "../../config.ts";
import { pool } from "../../db/pool.ts";
import { createShutdown, installSignalHandlers, lifecycleLog } from "../../lifecycle/shutdown.ts";
import { log, logSettings, logSink } from "../../observability/logger.ts";
import { InboxProcessor } from "./inbox.ts";
import { WebhookDispatcher } from "./outbox.ts";
import { createHttpTransport } from "./transport.ts";

// Lecture 30: `npm run webhooks:worker`. One loop, PostgreSQL only (no Redis): apply inbound events,
// materialize outbox events, send due deliveries. Any number of these processes may run: every claim
// uses FOR UPDATE SKIP LOCKED (inbox) or a lease (deliveries).
const cfg = loadConfig(parseWebhookConfig);
logSettings.service = "webhooks";
logSettings.level = cfg.logLevel;
logSink.write = (line) => console.log(line);

const policy = { allowLoopbackHttp: cfg.allowLoopbackHttp };
const inbox = new InboxProcessor(pool);
const dispatcher = new WebhookDispatcher(pool, {
  policy,
  transport: createHttpTransport({ policy, timeoutMs: cfg.deliveryTimeoutMs }),
  maxAttempts: cfg.maxAttempts,
  leaseMs: Math.max(30_000, cfg.deliveryTimeoutMs * 3), // longer than one send, so a live sender keeps its claim
});

let stopping = false;
let wake: (() => void) | undefined;
async function loop(): Promise<void> {
  while (!stopping) {
    try {
      await inbox.drain(100);
      await dispatcher.materialize();
      await dispatcher.deliverDue();
    } catch (err) {
      log("error", "webhooks.loop_error", { error: err }); // error NAME only (logger redaction)
    }
    if (stopping) break;
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, cfg.pollMs).unref();
    });
  }
}
const running = loop();

// Lecture 19 order: stop taking new work and let the current iteration finish (its in-flight sends are
// bounded by the delivery timeout), THEN close the pool. A send cut off by the deadline is re-sent after
// its lease expires (at-least-once), exactly as after a crash.
const shutdown = createShutdown({
  deadlineMs: cfg.shutdownTimeoutMs,
  log: lifecycleLog,
  exit: (code) => process.exit(code),
  steps: [
    { name: "webhooks-loop-stop", run: async () => { stopping = true; wake?.(); await running; } },
    { name: "postgres-pool-end", run: () => pool.end() },
  ],
});
installSignalHandlers(shutdown);
console.log(JSON.stringify({ worker: "webhooks", started: true, loopbackFixtures: cfg.allowLoopbackHttp }));
