/**
 * Tool handlers for the Boarding Pass example.
 *
 * The declarations live in `leftspin/tools/*.yaml`, and they are the only copy of
 * each schema: the model is shown the file and arguments are validated against it,
 * so these handlers carry behaviour and nothing else. (If one of them did carry a
 * `schema`, it would be ignored — the file always wins.)
 */
import type { Tool } from "../../src/index.ts";

const FLIGHTS = [
  { id: "TP-1042", from: "Istanbul", to: "Lisbon", date: "2026-05-14", price_eur: 189, seats_left: 4 },
  { id: "TP-1044", from: "Istanbul", to: "Lisbon", date: "2026-05-15", price_eur: 149, seats_left: 11 },
];

const searchFlights: Tool = {
  name: "search_flights",
  async run(args) {
    const { from, to, date } = args as { from: string; to: string; date?: string };
    const matches = FLIGHTS.filter(
      (f) =>
        f.from.toLowerCase() === from.toLowerCase() &&
        f.to.toLowerCase() === to.toLowerCase() &&
        (date === undefined || f.date === date),
    );
    return { flights: matches };
  },
};

/** The journal is what keeps this from charging twice: see ARCHITECTURE.md. */
const booked: string[] = [];

const bookSeat: Tool = {
  name: "book_seat",
  async run(args, ctx) {
    const { flight_id, passenger } = args as { flight_id: string; passenger: string };
    // A real app posts to its own API here, with ctx.idempotencyKey as the
    // request-dedup header so a retry after a crash collapses server-side.
    const key = `${flight_id}:${passenger}:${ctx.idempotencyKey}`;
    if (booked.includes(key)) return { booked: true, replay: true };
    booked.push(key);
    return { booked: true, flight_id, passenger, confirmation: "BP-77821" };
  },
};

export default {
  tools: [searchFlights, bookSeat],
};
