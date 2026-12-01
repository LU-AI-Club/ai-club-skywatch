// Map sidebar search. Finds live aircraft (callsign, ICAO hex, squawk) and
// no-fly zones (id or name); picking a result is handed back to the page, which
// moves the map. With an empty query it instead lists the aircraft currently in
// the map view, so there's always something to scroll through. Pure UI — it
// owns only the query text.
import { useMemo, useState } from "react";
import type { AircraftFeature } from "../api/types";
import { zoneColor, type ZoneFeature } from "../pages/nfz/zones";

const MAX_AIRCRAFT = 8;
const MAX_ZONES = 5;

type Result =
  | { kind: "aircraft"; key: string; aircraft: AircraftFeature; rank: number }
  | { kind: "zone"; key: string; zone: ZoneFeature; rank: number };

// 0 = exact, 1 = starts-with, 2 = contains, null = no match. Lower is better.
function matchRank(value: string | null | undefined, q: string): number | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (v === q) return 0;
  if (v.startsWith(q)) return 1;
  if (v.includes(q)) return 2;
  return null;
}

function bestRank(values: (string | null | undefined)[], q: string): number | null {
  let best: number | null = null;
  for (const v of values) {
    const r = matchRank(v, q);
    if (r !== null && (best === null || r < best)) best = r;
  }
  return best;
}

function altitudeLabel(alt: string | null): string {
  if (!alt) return "alt —";
  if (alt.toLowerCase() === "ground") return "on ground";
  const n = Number(alt);
  return Number.isFinite(n) ? `${n.toLocaleString()} ft` : alt;
}

// One aircraft row — shared by the search results and the in-view list.
function AircraftItem({
  feature,
  onPick,
}: {
  feature: AircraftFeature;
  onPick: (icao24: string) => void;
}) {
  const p = feature.properties;
  return (
    <button
      type="button"
      role="listitem"
      className="map-search-item"
      onClick={() => onPick(p.icao24)}
    >
      <span className="map-search-title">{p.callsign?.trim() || "No callsign"}</span>
      <span className="map-search-meta">
        {p.icao24.toUpperCase()} · {altitudeLabel(p.altitude)}
        {p.squawk ? ` · sq ${p.squawk}` : ""}
      </span>
    </button>
  );
}

export function MapSearch({
  aircraft,
  zones,
  aircraftInView,
  inViewTotal,
  onPickAircraft,
  onPickZone,
}: {
  aircraft: AircraftFeature[];
  zones: ZoneFeature[];
  // Aircraft inside the current map bounds (already capped + sorted by the page).
  aircraftInView: AircraftFeature[];
  // How many were in view before the cap, for the "showing N of M" label.
  inViewTotal: number;
  onPickAircraft: (icao24: string) => void;
  onPickZone: (zone: ZoneFeature) => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();

  const { aircraftResults, zoneResults, aircraftTotal, zoneTotal } = useMemo(() => {
    if (!q) return { aircraftResults: [], zoneResults: [], aircraftTotal: 0, zoneTotal: 0 };

    const a: Result[] = [];
    for (const f of aircraft) {
      const p = f.properties;
      const rank = bestRank([p.callsign, p.icao24, p.squawk], q);
      if (rank !== null) a.push({ kind: "aircraft", key: p.icao24, aircraft: f, rank });
    }
    const z: Result[] = [];
    for (const zone of zones) {
      const p = zone.properties;
      const rank = bestRank([p.zone_id, p.name], q);
      if (rank !== null) z.push({ kind: "zone", key: p.zone_id ?? p.name ?? "", zone, rank });
    }
    const byRank = (x: Result, y: Result) => x.rank - y.rank || x.key.localeCompare(y.key);
    a.sort(byRank);
    z.sort(byRank);
    return {
      aircraftResults: a.slice(0, MAX_AIRCRAFT),
      zoneResults: z.slice(0, MAX_ZONES),
      aircraftTotal: a.length,
      zoneTotal: z.length,
    };
  }, [q, aircraft, zones]);

  const firstAircraft = aircraftResults.find((r) => r.kind === "aircraft");

  return (
    <div className="map-search">
      <div className="map-search-box">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              if (firstAircraft && firstAircraft.kind === "aircraft") {
                onPickAircraft(firstAircraft.aircraft.properties.icao24);
              } else if (zoneResults[0]?.kind === "zone") {
                onPickZone(zoneResults[0].zone);
              }
            }
            if (e.key === "Escape") setQuery("");
          }}
          placeholder="Callsign, ICAO, squawk, zone…"
          aria-label="Search aircraft and no-fly zones"
          spellCheck={false}
          autoComplete="off"
        />
      </div>

      {/* Empty query: browse everything currently on the map. */}
      {!q && (
        <div className="map-search-results" role="list" aria-live="polite">
          <div className="map-search-group">
            In view · {inViewTotal}
            {inViewTotal > aircraftInView.length ? ` (showing ${aircraftInView.length})` : ""}
          </div>
          {aircraftInView.length === 0 ? (
            <div className="map-search-empty">No aircraft in view.</div>
          ) : (
            aircraftInView.map((f) => (
              <AircraftItem key={`v-${f.properties.icao24}`} feature={f} onPick={onPickAircraft} />
            ))
          )}
        </div>
      )}

      {/* Active query: matched aircraft and zones. */}
      {q && (
        <div className="map-search-results" role="list" aria-live="polite">
          {aircraftTotal === 0 && zoneTotal === 0 && (
            <div className="map-search-empty">No matches for “{query.trim()}”</div>
          )}

          {aircraftTotal > 0 && (
            <div className="map-search-group">
              Aircraft · {aircraftTotal}
              {aircraftTotal > MAX_AIRCRAFT ? ` (top ${MAX_AIRCRAFT})` : ""}
            </div>
          )}
          {aircraftResults.map((r) =>
            r.kind === "aircraft" ? (
              <AircraftItem key={`a-${r.key}`} feature={r.aircraft} onPick={onPickAircraft} />
            ) : null,
          )}

          {zoneTotal > 0 && (
            <div className="map-search-group">
              No-fly zones · {zoneTotal}
              {zoneTotal > MAX_ZONES ? ` (top ${MAX_ZONES})` : ""}
            </div>
          )}
          {zoneResults.map((r) =>
            r.kind === "zone" ? (
              <button key={`z-${r.key}`} type="button" role="listitem"
                className="map-search-item" onClick={() => onPickZone(r.zone)}>
                <span className="map-search-title">
                  <span
                    className="swatch"
                    style={{ background: zoneColor(r.zone.properties.zone_type) }}
                  />
                  {r.zone.properties.zone_id ?? r.zone.properties.name}
                </span>
                <span className="map-search-meta">
                  {r.zone.properties.name ?? r.zone.properties.zone_type}
                </span>
              </button>
            ) : null,
          )}
        </div>
      )}
    </div>
  );
}
