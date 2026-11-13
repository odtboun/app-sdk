/**
 * Tool handlers for the Boarding Pass example.
 *
 * The declarations live in `leftspin/tools/*.yaml` and the harness refuses to
 * start if this file disagrees with them — the YAML is what the model sees, so
 * there is exactly one copy of each schema.
 */
import type { Tool } from "../../src/index.ts";

const FLIGHTS = [
  { id: "TP-1042", from: "Istanbul", to: "Lisbon", date: "2026-05-14", price_eur: 189, seats_left: 4 },
  { id: "TP-1044", from: "Istanbul", to: "Lisbon", date: "2026-05-15", price_eur: 149, seats_left: 11 },
];

const searchFlights: Tool = {
  name: "search_flights",
  description: "Find flights between two cities on a date",
  mode: "idempotent",
  schema: {
    type: "object",
    properties: {
      from: { type: "string", description: "origin city, e.g. Istanbul" },
      to: { type: "string", description: "destination city, e.g. Lisbon" },
      date: { type: "string", description: "departure date, YYYY-MM-DD" },
    },
    required: ["from", "to"],
    additionalProperties: false,
  },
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
  description: "Book one seat on a flight for a named passenger. Charges the card on file.",
  mode: "unreconcilable",
  schema: {
    type: "object",
    properties: {
      flight_id: { type: "string", description: "id returned by search_flights" },
      passenger: { type: "string", description: "full name on the booking" },
    },
    required: ["flight_id", "passenger"],
    additionalProperties: false,
  },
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
