-- Lecture 25: direct (presigned) and multipart uploads. The SAME assets table and state machine, extended:
--   * kind 'lab': a synthetic large object for the multipart / resume / download lab (never a product feature)
--   * status ABORTED: the owner cancelled an upload that had not been finalized
--   * mode: 'proxied' (lecture 24), 'single' (one signed PUT to a STAGING key) or 'multipart' (signed part URLs)
--   * the client's CLAIM is stored (expected size / sha256 / type): finalize compares the real bytes with it
--   * verifying_since: a lease, so a finalize that crashed half-way can be retried instead of stuck forever
-- Signed URLs are NEVER stored. Rollback: drop the added columns and restore the two CHECK constraints.
ALTER TABLE assets DROP CONSTRAINT assets_kind_check;
ALTER TABLE assets ADD CONSTRAINT assets_kind_check CHECK (kind IN ('cover', 'lab'));
ALTER TABLE assets DROP CONSTRAINT assets_status_check;
ALTER TABLE assets ADD CONSTRAINT assets_status_check CHECK (status IN ('PENDING', 'VERIFYING', 'READY', 'FAILED', 'REPLACED', 'ABORTED'));

ALTER TABLE assets
  ADD COLUMN mode            TEXT NOT NULL DEFAULT 'proxied' CHECK (mode IN ('proxied', 'single', 'multipart')),
  -- single mode: the key the client may PUT to. It is copied to object_key at finalize; object_key itself is never signed for PUT.
  ADD COLUMN staging_key     TEXT UNIQUE CHECK (staging_key IS NULL OR char_length(staging_key) <= 200),
  ADD COLUMN upload_id       TEXT,
  ADD COLUMN expected_size   BIGINT CHECK (expected_size IS NULL OR expected_size > 0),
  ADD COLUMN expected_sha256 TEXT   CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN expected_type   TEXT,
  ADD COLUMN part_size       INTEGER CHECK (part_size IS NULL OR part_size >= 5242880),
  ADD COLUMN part_count      INTEGER CHECK (part_count IS NULL OR part_count BETWEEN 1 AND 10000),
  ADD COLUMN verifying_since TIMESTAMPTZ;
CREATE INDEX assets_owner_active_idx ON assets (owner_id) WHERE status IN ('PENDING', 'VERIFYING');
