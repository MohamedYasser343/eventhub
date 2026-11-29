import type pg from "pg";
import { withTransaction } from "../../db/pool.ts";

export type AssetStatus = "PENDING" | "VERIFYING" | "READY" | "FAILED" | "REPLACED" | "ABORTED";

export type AssetKind = "cover" | "lab";
export type UploadMode = "proxied" | "single" | "multipart";

export interface Asset {
  id: number;
  eventId: number;
  ownerId: number;
  kind: AssetKind;
  mode: UploadMode;
  objectKey: string;
  stagingKey: string | null;
  uploadId: string | null;
  expectedSize: number | null;
  expectedSha256: string | null;
  expectedType: string | null;
  partSize: number | null;
  partCount: number | null;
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
  kind: AssetKind;
  mode: UploadMode;
  object_key: string;
  staging_key: string | null;
  upload_id: string | null;
  expected_size: number | null;
  expected_sha256: string | null;
  expected_type: string | null;
  part_size: number | null;
  part_count: number | null;
  original_filename: string | null;
  content_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  status: AssetStatus;
  failure_reason: string | null;
  expires_at: Date;
  created_at: Date;
}
const COLS = "id, event_id, owner_id, kind, mode, object_key, staging_key, upload_id, expected_size, expected_sha256, expected_type, part_size, part_count, original_filename, content_type, size_bytes, sha256, status, failure_reason, expires_at, created_at";
const toAsset = (r: Row): Asset => ({
  id: r.id, eventId: r.event_id, ownerId: r.owner_id, kind: r.kind, mode: r.mode, objectKey: r.object_key, stagingKey: r.staging_key,
  uploadId: r.upload_id, expectedSize: r.expected_size, expectedSha256: r.expected_sha256, expectedType: r.expected_type,
  partSize: r.part_size, partCount: r.part_count, originalFilename: r.original_filename,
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

  // ---------------- lecture 25: direct and multipart uploads ----------------

  async get(id: number): Promise<Asset | undefined> {
    const r = await this.pool.query<Row>(`SELECT ${COLS} FROM assets WHERE id = $1`, [id]);
    return r.rows[0] ? toAsset(r.rows[0]) : undefined;
  }

  // Quota check and insert are ONE transaction behind a per-user advisory lock, so two parallel init calls cannot both
  // slip under the limit. Unexpired PENDING/VERIFYING rows count as "active"; expired ones do not (reconciliation fails them).
  createDirect(a: {
    eventId: number; ownerId: number; kind: AssetKind; mode: UploadMode; objectKey: string; stagingKey: string | null; filename: string | null;
    expected: { size: number; sha256: string; type: string }; partSize: number | null; partCount: number | null; ttlSeconds: number; maxActive: number;
  }): Promise<{ ok: true; asset: Asset } | { ok: false; reason: "quota" }> {
    return withTransaction(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(25, $1)", [a.ownerId]);
      const active = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM assets WHERE owner_id = $1 AND status IN ('PENDING', 'VERIFYING') AND expires_at > now()", [a.ownerId]);
      if (active.rows[0]!.n >= a.maxActive) return { ok: false as const, reason: "quota" as const };
      const r = await c.query<Row>(
        `INSERT INTO assets (event_id, owner_id, kind, mode, object_key, staging_key, original_filename, status, expected_size, expected_sha256, expected_type, part_size, part_count, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, $9, $10, $11, $12, now() + make_interval(secs => $13)) RETURNING ${COLS}`,
        [a.eventId, a.ownerId, a.kind, a.mode, a.objectKey, a.stagingKey, a.filename, a.expected.size, a.expected.sha256, a.expected.type, a.partSize, a.partCount, a.ttlSeconds],
      );
      return { ok: true as const, asset: toAsset(r.rows[0]!) };
    }, this.pool);
  }

  async setUploadId(id: number, uploadId: string): Promise<void> {
    await this.pool.query("UPDATE assets SET upload_id = $2 WHERE id = $1 AND status = 'PENDING'", [id, uploadId]);
  }

  // The finalize gate. PENDING -> VERIFYING only while the intent is unexpired; a VERIFYING row whose lease ran out
  // (the previous finalize crashed or hung) may be claimed again. Exactly one concurrent caller gets the row.
  async claimFinalize(id: number, leaseSeconds: number): Promise<Asset | undefined> {
    const r = await this.pool.query<Row>(
      `UPDATE assets SET status = 'VERIFYING', verifying_since = now()
       WHERE id = $1 AND ((status = 'PENDING' AND expires_at > now()) OR (status = 'VERIFYING' AND verifying_since < now() - make_interval(secs => $2)))
       RETURNING ${COLS}`,
      [id, leaseSeconds],
    );
    return r.rows[0] ? toAsset(r.rows[0]) : undefined;
  }

  // The abort gate: only an unfinalized upload can be aborted. A finalize that already claimed the row wins.
  async abort(id: number): Promise<Asset | undefined> {
    const r = await this.pool.query<Row>(`UPDATE assets SET status = 'ABORTED' WHERE id = $1 AND status = 'PENDING' RETURNING ${COLS}`, [id]);
    return r.rows[0] ? toAsset(r.rows[0]) : undefined;
  }

  async markReady(id: number, v: { sizeBytes: number; sha256: string; contentType: string }): Promise<Asset | undefined> {
    const r = await this.pool.query<Row>(
      `UPDATE assets SET status = 'READY', size_bytes = $2, sha256 = $3, content_type = $4, failure_reason = NULL WHERE id = $1 AND status = 'VERIFYING' RETURNING ${COLS}`,
      [id, v.sizeBytes, v.sha256, v.contentType],
    );
    return r.rows[0] ? toAsset(r.rows[0]) : undefined;
  }

  async deleteRow(id: number): Promise<void> {
    await this.pool.query("DELETE FROM assets WHERE id = $1 AND status IN ('FAILED', 'REPLACED', 'ABORTED')", [id]);
  }
}
