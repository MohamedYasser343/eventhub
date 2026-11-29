-- Lecture 24: file bytes live in object storage; PostgreSQL keeps only identity and state.
-- One row per uploaded object. The OBJECT KEY is stored (never a signed/expiring URL, never a secret).
-- PostgreSQL and the object store share no transaction, so the lifecycle is an explicit state machine:
--   PENDING (intent persisted BEFORE any byte moves) -> VERIFYING (bytes stored, being checked)
--   -> READY (verified; the only state ever served) | FAILED (rejected or the upload died)
--   READY -> REPLACED when a newer cover wins; REPLACED/FAILED rows are reclaimed by reconciliation.
-- Rollback: ALTER TABLE events DROP COLUMN cover_asset_id; DROP TABLE assets;
CREATE TABLE assets (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id          BIGINT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  owner_id          BIGINT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  kind              TEXT   NOT NULL CHECK (kind IN ('cover')),
  -- Server-generated and unique: events/<eventId>/covers/<random>.<ext>. Original names are never part of a key.
  object_key        TEXT   NOT NULL UNIQUE CHECK (char_length(object_key) <= 200),
  original_filename TEXT   CHECK (original_filename IS NULL OR char_length(original_filename) <= 200),
  content_type      TEXT,                 -- from the SNIFFED bytes once verified, not from the client's header
  size_bytes        BIGINT CHECK (size_bytes IS NULL OR size_bytes >= 0),
  sha256            TEXT   CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  status            TEXT   NOT NULL CHECK (status IN ('PENDING', 'VERIFYING', 'READY', 'FAILED', 'REPLACED')),
  failure_reason    TEXT,                 -- a short code (never a message that could echo data)
  expires_at        TIMESTAMPTZ NOT NULL, -- a PENDING/VERIFYING row older than this is abandoned (reconciliation)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- READY means verified: size, digest and type are all known.
  CONSTRAINT assets_ready_is_verified CHECK (status <> 'READY' OR (size_bytes IS NOT NULL AND sha256 IS NOT NULL AND content_type IS NOT NULL))
);
CREATE INDEX assets_event_id_idx ON assets (event_id);
CREATE INDEX assets_status_expires_idx ON assets (status, expires_at);

-- At most ONE active cover per event, enforced by the database (a pointer, not a flag that two writers could both set).
ALTER TABLE events ADD COLUMN cover_asset_id BIGINT REFERENCES assets (id) ON DELETE SET NULL;
CREATE TRIGGER assets_updated_at BEFORE UPDATE ON assets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
