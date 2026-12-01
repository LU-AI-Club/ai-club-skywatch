// The one source of truth for aircraft "kind" — used by the map's plane icons,
// the map legend, AND the type filter, so all three show the same categories,
// labels and colors. Derived from the ADS-B emitter category only:
//   A1/A2 light = Private · A3/A4/A5 large = Passenger · A7 = Helicopter ·
//   everything else (no category, gliders, drones, ground) = Unknown.
export type AircraftKind = "passenger" | "private" | "helicopter" | "unknown";

export function aircraftKind(category: string | null | undefined): AircraftKind {
  switch ((category ?? "").trim().toUpperCase()) {
    case "A3":
    case "A4":
    case "A5":
      return "passenger";
    case "A1":
    case "A2":
      return "private";
    case "A7":
      return "helicopter";
    default:
      return "unknown";
  }
}

// Order drives the legend and the filter rows. These labels and colors ARE the
// map key: change them here and the icons, legend and filter all move together.
export const AIRCRAFT_KINDS: { key: AircraftKind; label: string; color: string }[] = [
  { key: "passenger", label: "Passenger", color: "#38bdf8" }, // sky blue
  { key: "private", label: "Private", color: "#facc15" }, // gold
  { key: "helicopter", label: "Helicopter", color: "#f472b6" }, // pink
  { key: "unknown", label: "Unknown", color: "#94a3b8" }, // slate
];

export const KIND_COLOR = Object.fromEntries(
  AIRCRAFT_KINDS.map((k) => [k.key, k.color]),
) as Record<AircraftKind, string>;

export const KIND_LABEL = Object.fromEntries(
  AIRCRAFT_KINDS.map((k) => [k.key, k.label]),
) as Record<AircraftKind, string>;
