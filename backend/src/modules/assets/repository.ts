import type pg from "pg";
import { withTransaction } from "../../db/pool.ts";

export type AssetStatus = "PENDING" | "VERIFYING" | "READY" | "FAILED" | "REPLACED";

export interface Asset {
  id: number;
  eventId: number;
  ownerId: number;
  objectKey: string;
  originalFilename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  status: AssetStatus;
  failureReason: string | null;
  expiresAt: Date;
  createdAt: Date;
}

interface Row {
  id: number;
  event_id: number;
  owner_id: number;
  object_key: string;
  original_filename: string | null;
  content_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  status: AssetStatus;
  failure_reason: string | null;
  expires_at: Date;
  created_at: Date;
}
const COLS = "id, event_id, owner_id, object_key, original_filename, content_type, size_bytes, sha256, status, failure_reason, expires_at, created_at";
const toAsset = (r: Row): Asset => ({
  id: r.id, eventId: r.event_id, ownerId: r.owner_id, objectKey: r.object_key, originalFilename: r.original_filename,
  contentType: r.content_type, sizeBytes: r.size_bytes, sha256: r.sha256, status: r.status, failureReason: r.failure_reason,
  expiresAt: r.expires_at, createdAt: r.created_at,
});

export type AttachOutcome =
  | { ok: true; asset: Asset; previous: { id: number; objectKey: string } | undefined }
  | { ok: false; reason: "event-gone" | "not-verifying" };

// Test-only seam (like BookingFaults): lets a test fail the database step AFTER the bytes are stored.
// Never wired from configuration or from a request.
export interface AssetFaults {
  beforeAttach?: () => Promise<void>;
}

export class PgAssetRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly faults: AssetFaults = {},
  ) {}

  // Intent is persisted BEFORE a single byte is stored: whatever happens next, the row says what we meant to do.
  async createPending(eventId: number, ownerId: number, objectKey: string, filename: string | null, ttlSeconds: number): Promise<Asset> {
    return toAsset(
      (
        await this.pool.query<Row>(
          `INSERT INTO assets (event_id, owner_id, kind, object_key, original_filename, status, expires_at)
           VALUES ($1, $2, 'cover', $3, $4, 'PENDING', now() + make_interval(secs => $5)) RETURNING ${COLS}`,
          [eventId, ownerId, objectKey, filename, ttlSeconds],
        )
      ).rows[0]!,
    );
  }

  // Conditional transitions: the WHERE clause is the state machine. 0 rows = somebody else moved it first.
  async markVerifying(id: number): Promise<boolean> {
    return (await this.pool.query("UPDATE assets SET status = 'VERIFYING' WHERE id = $1 AND status = 'PENDING'", [id])).rowCount === 1;
  }
  async markFailed(id: number, reason: string): Promise<boolean> {
    return (
      (await this.pool.query("UPDATE assets SET status = 'FAILED', failure_reason = $2 WHERE id = $1 AND status IN ('PENDING', 'VERIFYING')", [id, reason])).rowCount === 1
    );
  }

  // The ONE place a cover becomes visible. One transaction: lock the event row (serializes concurrent replacements of
  // THIS event), flip the verified asset to READY, repoint events.cover_asset_id, retire the previous cover. The
  // previous object is NOT deleted here: the caller deletes it after COMMIT, so a rollback never loses the old cover.
  attachCover(assetId: number, eventId: number, v: { sizeBytes: number; sha256: string; contentType: string }): Promise<AttachOutcome> {
    return withTransaction(async (c): Promise<AttachOutcome> => {
      await this.faults.beforeAttach?.();
      const ev = await c.query<{ cover_asset_id: number | null }>("SELECT cover_asset_id FROM events WHERE id = $1 FOR UPDATE", [eventId]);
      if (ev.rowCount !== 1) return { ok: false, reason: "event-gone" };
      const ready = await c.query<Row>(
        `UPDATE assets SET status = 'READY', size_bytes = $2, sha256 = $3, content_type = $4, failure_reason = NULL
         WHERE id = $1 AND status = 'VERIFYING' RETURNING ${COLS}`,
        [assetId, v.sizeBytes, v.sha256, v.contentType],
      );
      if (ready.rowCount !== 1) return { ok: false, reason: "not-verifying" };
      const previousId = ev.rows[0]!.cover_asset_id;
      let previous: { id: number; objectKey: string } | undefined;
      if (previousId !== null && previousId !== assetId) {
        const old = await c.query<{ id: number; object_key: string }>("UPDATE assets SET status = 'REPLACED' WHERE id = $1 AND status = 'READY' RETURNING id, object_key", [previousId]);
        if (old.rowCount === 1) previous = { id: old.rows[0]!.id, objectKey: old.rows[0]!.object_key };
      }
      await c.query("UPDATE events SET cover_asset_id = $2 WHERE id = $1", [eventId, assetId]);
      return { ok: true, asset: toAsset(ready.rows[0]!), previous };
    }, this.pool);
  }

  async coverOf(eventId: number): Promise<Asset | undefined> {
    const r = await this.pool.query<Row>(
      `SELECT ${COLS.split(", ").map((c) => `a.${c}`).join(", ")} FROM events e JOIN assets a ON a.id = e.cover_asset_id
       WHERE e.id = $1 AND a.status = 'READY'`,
      [eventId],
    );
    return r.rows[0] ? toAsset(r.rows[0]) : undefined;
  }

  async deleteRow(id: number): Promise<void> {
    await this.pool.query("DELETE FROM assets WHERE id = $1 AND status IN ('FAILED', 'REPLACED')", [id]);
  }
}
