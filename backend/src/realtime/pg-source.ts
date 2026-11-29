import type pg from "pg";
import type { InventorySource, InventoryState } from "./hub.ts";

// Authoritative read: straight from PostgreSQL, never through the cache (a stale cache is not the truth).
export class PgInventorySource implements InventorySource {
  constructor(private readonly pool: pg.Pool) {}
  async read(eventIds: number[]): Promise<InventoryState[]> {
    const r = await this.pool.query<{ id: number; seats: number; seats_version: number }>(
      "SELECT id, seats, seats_version FROM events WHERE id = ANY($1::bigint[])",
      [eventIds],
    );
    return r.rows.map((x) => ({ eventId: x.id, seats: x.seats, version: x.seats_version }));
  }
}
