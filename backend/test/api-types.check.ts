// Lecture 29: compile-time experiment. The types in src/api-types.generated.ts come FROM the
// contract (npm run api:types); the types below come from the server code. Assigning each to the
// other in both directions makes `npm run typecheck` fail when the two drift apart structurally.
// Limit: this proves nothing at runtime (no bytes are validated); test/contract.test.ts does that.
import type { components } from "../src/api-types.generated.ts";
import type { Booking } from "../src/modules/bookings/repository.ts";
import type { EventItem } from "../src/modules/events/repository.ts";
import type { Ticket } from "../src/modules/tickets/repository.ts";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const assertSame = <_T extends true>(): void => {};

assertSame<Same<components["schemas"]["Booking"], Booking>>();
assertSame<Same<components["schemas"]["Event"], EventItem>>();
assertSame<Same<components["schemas"]["OwnedTicket"], Ticket>>();
