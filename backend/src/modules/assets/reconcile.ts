import type pg from "pg";
import type { ObjectStore } from "../../storage/object-store.ts";
import { log } from "../../observability/logger.ts";

// Lecture 24: reconciliation. PostgreSQL and the object store share no transaction, so a crash between the two
// leaves either (a) a row with no usable object, or (b) an object with no usable row. This is the safety net:
// bounded, idempotent, and safe to run while uploads are in flight (every step is a conditional transition or
// relies on the write ORDER: the row is always inserted BEFORE its object is written).
//
//   1. expire   PENDING/VERIFYING rows past expires_at     -> FAILED (an abandoned/crashed upload)
//   2. reclaim  FAILED and REPLACED rows                    -> delete the object (idempotent), then the row
//   3. orphans  objects under `events/` with NO row at all  -> delete (only if older than `graceMs`)
//
// It never touches a READY row or the object of a PENDING/VERIFYING row that has not expired.
export interface ReconcileReport {
  expired: number;
  reclaimed: number;
  orphansDeleted: number;
  orphanBytes: number;
  errors: number;
}

export async function reconcileAssets(pool: pg.Pool, store: ObjectStore, opts: { graceMs?: number; batch?: number } = {}): Promise<ReconcileReport> {
  const graceMs = opts.graceMs ?? 10 * 60_000; // an object younger than this is never judged an orphan
  const batch = opts.batch ?? 200;
  const report: ReconcileReport = { expired: 0, reclaimed: 0, orphansDeleted: 0, orphanBytes: 0, errors: 0 };

  report.expired = (
    await pool.query("UPDATE assets SET status = 'FAILED', failure_reason = 'expired' WHERE status IN ('PENDING', 'VERIFYING') AND expires_at < now()")
  ).rowCount ?? 0;

  for (;;) {
    const dead = await pool.query<{ id: number; object_key: string }>("SELECT id, object_key FROM assets WHERE status IN ('FAILED', 'REPLACED') ORDER BY id LIMIT $1", [batch]);
    if (dead.rowCount === 0) break;
    let progressed = 0;
    for (const row of dead.rows) {
      try {
        await store.delete(row.object_key); // deleting a missing key succeeds: a retry after a crash is safe
        // Conditional: if the row is somehow not dead any more nothing is removed.
        progressed += (await pool.query("DELETE FROM assets WHERE id = $1 AND status IN ('FAILED', 'REPLACED')", [row.id])).rowCount ?? 0;
        report.reclaimed++;
      } catch {
        report.errors++; // storage down: leave the row, the next run retries
        log("warn", "assets.reconcile_step_failed", { step: "reclaim", assetId: row.id });
      }
    }
    if (progressed === 0) break; // nothing could be removed this round: do not spin
  }

  const cutoff = Date.now() - graceMs;
  let page: { key: string; size: number }[] = [];
  const sweep = async () => {
    if (page.length === 0) return;
    const known = await pool.query<{ object_key: string }>("SELECT object_key FROM assets WHERE object_key = ANY($1)", [page.map((o) => o.key)]);
    const have = new Set(known.rows.map((r) => r.object_key));
    for (const o of page) {
      if (have.has(o.key)) continue;
      try {
        await store.delete(o.key);
        report.orphansDeleted++;
        report.orphanBytes += o.size;
      } catch {
        report.errors++;
      }
    }
    page = [];
  };
  for await (const o of store.list("events/")) {
    if (o.lastModified.getTime() > cutoff) continue; // too young: could be an upload racing its own commit
    page.push({ key: o.key, size: o.size });
    if (page.length >= batch) await sweep();
  }
  await sweep();
  log("info", "assets.reconcile", { ...report });
  return report;
}
