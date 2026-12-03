-- Lecture 30: webhooks. Synthetic data and a MOCK payment provider only (no real payments).
--
-- Inbound: a signed callback is stored in webhook_inbox (durable acceptance) BEFORE the 2xx; a worker
-- applies it to payment_intents in one transaction with the inbox status (idempotent business effect).
-- Outbound: booking.created is written to outbox_events in the SAME transaction as the booking; a
-- dispatcher materializes one webhook_deliveries row per (event, subscription) and sends it signed.
-- Rollback: DROP TABLE webhook_attempts, webhook_deliveries, outbox_events, webhook_subscriptions,
--           webhook_inbox, payment_intents;

-- Isolated mock payment state. Bookings keep their lecture 23 semantics (seats are taken at booking time);
-- this table only records whether the synthetic payment for a booking was confirmed or refunded.
-- UNIQUE (booking_id): at most one payment per booking, so two distinct provider events can never
-- confirm the same booking twice. Created by trusted code only (no public checkout route).
CREATE TABLE payment_intents (
  id           TEXT PRIMARY KEY CHECK (id ~ '^pay_[A-Za-z0-9]{1,48}$'),
  booking_id   BIGINT NOT NULL UNIQUE REFERENCES bookings (id) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), -- minor units (piastres for EGP)
  currency     TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'refunded')),
  paid_at      TIMESTAMPTZ,
  refunded_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Durable inbox. The primary key IS the idempotency key: a redelivered or concurrently delivered
-- event (same provider + event id) can never create a second row, in any API process.
CREATE TABLE webhook_inbox (
  provider        TEXT NOT NULL CHECK (provider ~ '^[a-z0-9-]{1,32}$'),
  event_id        TEXT NOT NULL CHECK (event_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_type      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  -- pending -> processed | quarantined (authenticated but not applicable: unknown/mismatched reference)
  --         -> failed (processing kept erroring; needs an operator redrive)
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'quarantined', 'failed')),
  outcome         TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ,
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX webhook_inbox_pending_idx ON webhook_inbox (next_attempt_at) WHERE status = 'pending';

-- Organizer subscriptions. The secret is stored here in plain text: a deliberate LEARNING simplification
-- (production: a secret-manager reference or envelope encryption). It is never logged or returned.
CREATE TABLE webhook_subscriptions (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id    BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  url         TEXT NOT NULL CHECK (char_length(url) BETWEEN 8 AND 2048),
  event_types TEXT[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 10),
  secret      TEXT NOT NULL CHECK (char_length(secret) BETWEEN 32 AND 128),
  enabled     BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhook_subscriptions_owner_idx ON webhook_subscriptions (owner_id);

-- Transactional outbox: immutable committed domain events. owner_id = organizer of the booked event at
-- commit time (who may receive it). materialized_at = deliveries were created for it.
CREATE TABLE outbox_events (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type     TEXT NOT NULL,
  booking_id     BIGINT REFERENCES bookings (id) ON DELETE CASCADE,
  owner_id       BIGINT NOT NULL,
  payload        JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  materialized_at TIMESTAMPTZ
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (id) WHERE materialized_at IS NULL;

-- One independent delivery per (event, subscription): one slow or failing subscriber never holds back another.
CREATE TABLE webhook_deliveries (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outbox_id       BIGINT NOT NULL REFERENCES outbox_events (id) ON DELETE CASCADE,
  -- Deleting a subscription deletes its pending deliveries (documented policy); disabling cancels them at send time.
  subscription_id BIGINT NOT NULL REFERENCES webhook_subscriptions (id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'delivered', 'failed', 'cancelled')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until     TIMESTAMPTZ,
  lease_token     TEXT,
  last_status     INTEGER,
  last_error      TEXT,
  delivered_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (outbox_id, subscription_id)
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status IN ('pending', 'processing');

-- Bounded, redacted attempt history: status code, error CLASS and latency only (no body, no URL, no secret).
CREATE TABLE webhook_attempts (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES webhook_deliveries (id) ON DELETE CASCADE,
  attempt     INTEGER NOT NULL,
  http_status INTEGER,
  error       TEXT,
  duration_ms INTEGER NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhook_attempts_delivery_idx ON webhook_attempts (delivery_id);
