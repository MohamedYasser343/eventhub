-- Lecture 26: a monotonic inventory revision per event. Live clients and other API processes use it to
-- ignore late or out-of-order notifications (a lower revision never replaces a higher one). The trigger
-- bumps it on EVERY change of events.seats (bookings, PUT/PATCH, manual SQL), inside the same row lock and
-- transaction as the change, so revision order equals commit order. Never derived from a wall clock.
-- Rollback: DROP TRIGGER events_seats_version ON events; DROP FUNCTION bump_seats_version(); ALTER TABLE events DROP COLUMN seats_version;
ALTER TABLE events ADD COLUMN seats_version BIGINT NOT NULL DEFAULT 0;

CREATE FUNCTION bump_seats_version() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.seats IS DISTINCT FROM OLD.seats THEN
    NEW.seats_version = OLD.seats_version + 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER events_seats_version BEFORE UPDATE OF seats ON events
  FOR EACH ROW EXECUTE FUNCTION bump_seats_version();
