import type pg from "pg";
import type { ObjectStore } from "../../storage/object-store.ts";
import { log } from "../../observability/logger.ts";

// Lectures 24-25: reconciliation. PostgreSQL and the object store share no transaction, so a crash between the two
// leaves either (a) a row with no usable object, (b) an object with no usable row, or (c) a multipart upload whose parts
// are billed but belong to nothing. This is the safety net: bounded, idempotent, safe to run while uploads are in flight
// (every step is a conditional transition, or relies on the write ORDER: the row is always inserted BEFORE its object).
//
//   1. expire    PENDING/VERIFYING rows past expires_at   -> FAILED (an abandoned or crashed upload)
//   2. reclaim   FAILED / REPLACED / ABORTED rows          -> abort the multipart upload, delete final + staging objects, then the row
//   3. orphans   objects under events/ and staging/ that no row references, older than `graceMs` -> delete
//   4. stragglers  open multipart uploads with no live (PENDING/VERIFYING) row, older than `graceMs` -> abort
//                  (catches parts that were still arriving when step 2 aborted: an abort does not stop in-flight part requests)
//
// It never touches READY rows, nor the objects/uploads of an unexpired PENDING/VERIFYING row.
export interface ReconcileReport {
  expired: number;
  reclaimed: number;
  orphansDeleted: number;
  orphanBytes: number;
  uploadsAborted: number;
  errors: number;
}

export async function reconcileAssets(pool: pg.Pool, store: ObjectStore, opts: { graceMs?: number; batch?: number } = {}): Promise<ReconcileReport> {
  const graceMs = opts.graceMs ?? 10 * 60_000; // an object/upload younger than this is never judged abandoned
  const batch = opts.batch ?? 200;
  const report: ReconcileReport = { expired: 0, reclaimed: 0, orphansDeleted: 0, orphanBytes: 0, uploadsAborted: 0, errors: 0 };

  report.expired = (
    await pool.query("UPDATE assets SET status = 'FAILED', failure_reason = 'expired' WHERE status IN ('PENDING', 'VERIFYING') AND expires_at < now()")
  ).rowCount ?? 0;

  for (;;) {
    const dead = await pool.query<{ id: number; object_key: string; staging_key: string | null; upload_id: string | null }>(
      "SELECT id, object_key, staging_key, upload_id FROM assets WHERE status IN ('FAILED', 'REPLACED', 'ABORTED') ORDER BY id LIMIT $1",
      [batch],
    );
    if (dead.rowCount === 0) break;
    let progressed = 0;
    for (const row of dead.rows) {
      try {
        if (row.upload_id) await store.abortMultipart(row.object_key, row.upload_id); // an unknown upload is fine
        await store.delete(row.object_key); // deleting a missing key succeeds: a retry after a crash is safe
        if (row.staging_key) await store.delete(row.staging_key);
        // Conditional: if the row is somehow not dead any more nothing is removed.
        progressed += (await pool.query("DELETE FROM assets WHERE id = $1 AND status IN ('FAILED', 'REPLACED', 'ABORTED')", [row.id])).rowCount ?? 0;
        report.reclaimed++;
      } catch {
        report.errors++; // storage down: leave the row, the next run retries
        log("warn", "assets.reconcile_step_failed", { step: "reclaim", assetId: row.id });
      }
    }
    if (progressed === 0) break; // nothing could be removed this round: do not spin
  }

  // ---- orphan objects: no row references the key (as final key or staging key)
  const cutoff = Date.now() - graceMs;
  for (const prefix of ["events/", "staging/"]) {
    let page: { key: string; size: number }[] = [];
    const sweep = async () => {
      if (page.length === 0) return;
      const keys = page.map((o) => o.key);
      const known = await pool.query<{ k: string }>("SELECT object_key AS k FROM assets WHERE object_key = ANY($1) UNION SELECT staging_key FROM assets WHERE staging_key = ANY($1)", [keys]);
      const have = new Set(known.rows.map((r) => r.k));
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
    for await (const o of store.list(prefix)) {
      if (o.lastModified.getTime() > cutoff) continue; // too young: could be an upload racing its own commit
      page.push({ key: o.key, size: o.size });
      if (page.length >= batch) await sweep();
    }
    await sweep();
  }

  // ---- straggler multipart uploads: open in storage, but no live row owns them
  try {
    for await (const u of store.listOpenUploads("events/")) {
      if (u.initiated.getTime() > cutoff) continue;
      const live = await pool.query("SELECT 1 FROM assets WHERE object_key = $1 AND upload_id = $2 AND status IN ('PENDING', 'VERIFYING')", [u.key, u.uploadId]);
      if (live.rowCount === 1) continue;
      await store.abortMultipart(u.key, u.uploadId);
      report.uploadsAborted++;
    }
  } catch {
    report.errors++;
  }
  log("info", "assets.reconcile", { ...report });
  return report;
}
