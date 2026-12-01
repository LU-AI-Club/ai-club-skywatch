// A rough aircraft class for the map's type filter. ADS-B never says
// "passenger" or "private"; it gives an emitter category (size/kind) and a
// callsign, so we combine the two:
//   A1 light · A2 small/medium · A3 large · A4 large high-vortex · A5 heavy
//   A6 high performance · A7 rotorcraft · B*/C* gliders, drones, ground, etc.
// A2 mixes regional airliners (PDT, JIA…) with business jets (EJA…), so the
// callsign breaks the tie. It is a best guess, not a certainty.
import type { AircraftProperties } from "./types";

export const AIRCRAFT_TYPES = [
  { key: "airliner", label: "Airliners", color: "#60a5fa" },
  { key: "private", label: "Private / small", color: "#4ade80" },
  { key: "helicopter", label: "Helicopters", color: "#fb923c" },
  { key: "other", label: "Other / unknown", color: "#cbd5e1" },
] as const;

export type AircraftType = (typeof AIRCRAFT_TYPES)[number]["key"];

// Fractional / private-jet operators that fly airline-style callsigns but are
// not scheduled airlines.
const PRIVATE_OPERATORS = new Set(["EJA", "EJM", "LXJ", "GAJ", "XOJ", "JTL", "VJT"]);

const AIRLINE_CALLSIGN = /^[A-Z]{3}\d/; // e.g. DAL1717
const N_NUMBER = /^N\d/; // US tail number, e.g. N123AB

export function classifyAircraft(
  p: Pick<AircraftProperties, "category" | "callsign">,
): AircraftType {
  const cat = (p.category ?? "").trim().toUpperCase();
  const callsign = (p.callsign ?? "").trim().toUpperCase();

  if (cat === "A7") return "helicopter";
  if (N_NUMBER.test(callsign) || PRIVATE_OPERATORS.has(callsign.slice(0, 3))) return "private";
  if (cat === "A3" || cat === "A4" || cat === "A5") return "airliner";
  if (cat === "A2" && AIRLINE_CALLSIGN.test(callsign)) return "airliner";
  if (cat === "A1" || cat === "A2" || cat === "A6") return "private";
  return "other";
}

export function aircraftTypeInfo(type: AircraftType) {
  return AIRCRAFT_TYPES.find((t) => t.key === type)!;
}
