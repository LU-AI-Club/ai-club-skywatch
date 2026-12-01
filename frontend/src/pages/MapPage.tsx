// The shared map page: live aircraft plus per-detector overlay modes you can
// toggle on and off. Each overlay reads its detector's endpoint and plots a
// point per detection. This page is platform-owned (shared design); the three
// detector dashboards are each team's own.
//
// A thin icon rail on the left opens one of two panels: a Search panel
// (find/scroll aircraft and no-fly zones, picking one flies the map there) and
// a Filters panel (aircraft-type filter + which detections to show).
import { useCallback, useEffect, useMemo, useState } from "react";
import * as L from "leaflet";
import { MapView } from "../map/MapView";
import { useLeafletMap } from "../map/mapContext";
import { useObservations } from "../api/observations";
import {
  useSpoofingDetections,
  useProximityDetections,
  useNoFlyZoneDetections,
} from "../api/hooks";
import type { Detection, AircraftFeature } from "../api/types";
import {
  AIRCRAFT_KINDS,
  aircraftKind,
  type AircraftKind,
} from "../map/aircraftKind";
import { useAirspace, type ZoneFeature } from "./nfz/zones";
import { MapSearch } from "../components/MapSearch";
import { SpoofingOverlay } from "./overlays/SpoofingOverlay";
import { NoFlyZoneOverlay } from "./overlays/NoFlyZoneOverlay";

// Detector-specific overlays. A key present here replaces the generic dot with
// that team's own component; a key absent falls back to DetectionOverlay, so
// adding one is additive and removing one cannot break the map.
const TEAM_OVERLAYS: Partial<
  Record<OverlayKey, (props: { detections: Detection[] }) => JSX.Element | null>
> = {
  spoofing: SpoofingOverlay,
  "no-fly-zone": NoFlyZoneOverlay,
};
import { ProximityOverlay } from "./overlays/ProximityOverlay";

const OVERLAYS = [
  { key: "spoofing", label: "Spoofing", color: "#a855f7" },
  { key: "proximity", label: "Proximity", color: "#22d3ee" },
  { key: "no-fly-zone", label: "No-fly zone", color: "#f59e0b" },
] as const;

type OverlayKey = (typeof OVERLAYS)[number]["key"];
type Panel = "search" | "filters" | null;

const SINCE_HOURS = 2;
const IN_VIEW_CAP = 100;

// A detector overlay: renders markers for detections that carry coordinates,
// and cleans itself up. Rendered inside <MapView>, so it can grab the raw map.
function DetectionOverlay({
  detections,
  color,
}: {
  detections: Detection[];
  color: string;
}) {
  const map = useLeafletMap();
  useEffect(() => {
    if (!map) return;
    const layer = L.layerGroup().addTo(map);
    for (const d of detections) {
      if (typeof d.latitude === "number" && typeof d.longitude === "number") {
        L.circleMarker([d.latitude, d.longitude], {
          radius: 9,
          color,
          weight: 2,
          fillColor: color,
          fillOpacity: 0.25,
        })
          .bindPopup(
            `<b>${d.detector_id ?? "detection"}</b><br/>severity: ${d.severity}<br/>confidence: ${
              typeof d.confidence === "number" ? d.confidence.toFixed(2) : "—"
            }`,
          )
          .addTo(layer);
      }
    }
    return () => {
      layer.remove();
    };
  }, [map, detections, color]);
  return null;
}

const SearchIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20l-3.5-3.5" />
  </svg>
);

const GearIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

export function MapPage() {
  const [panel, setPanel] = useState<Panel>("search");
  const [map, setMap] = useState<L.Map | null>(null);
  // Bumped whenever the map is panned/zoomed, so the "in view" list recomputes.
  const [viewTick, setViewTick] = useState(0);
  const [on, setOn] = useState<Record<OverlayKey, boolean>>({
    spoofing: true,
    proximity: true,
    "no-fly-zone": true,
  });
  // Aircraft-type filter: every kind shown until the user unticks one. Keyed by
  // the same AircraftKind the map's icons and legend use.
  const [kindOn, setKindOn] = useState<Record<AircraftKind, boolean>>({
    passenger: true,
    private: true,
    helicopter: true,
    unknown: true,
  });

  const { aircraft, lastUpdated, error } = useObservations();
  const { zones } = useAirspace();

  // All three always fetch (cheap); overlays render only when toggled on.
  const spoofing = useSpoofingDetections({ since_hours: SINCE_HOURS });
  const proximity = useProximityDetections({ since_hours: SINCE_HOURS });
  const noFlyZone = useNoFlyZoneDetections({ since_hours: SINCE_HOURS });
  const data: Record<OverlayKey, Detection[] | null> = {
    spoofing: spoofing.data,
    proximity: proximity.data,
    "no-fly-zone": noFlyZone.data,
  };

  // Count aircraft per kind for the filter labels.
  const kindCounts = useMemo(() => {
    const counts: Record<AircraftKind, number> = {
      passenger: 0,
      private: 0,
      helicopter: 0,
      unknown: 0,
    };
    for (const f of aircraft) counts[aircraftKind(f.properties.category)]++;
    return counts;
  }, [aircraft]);

  // When every kind is on we pass no filter at all (show everything); otherwise
  // the map draws only the enabled kinds.
  const allKindsOn = AIRCRAFT_KINDS.every((k) => kindOn[k.key]);
  const aircraftFilter = useMemo(
    () =>
      allKindsOn
        ? undefined
        : (f: AircraftFeature) => kindOn[aircraftKind(f.properties.category)],
    [allKindsOn, kindOn],
  );

  // Picking a search result moves the map.
  const flyToAircraft = useCallback(
    (icao24: string) => {
      if (!map) return;
      const f = aircraft.find((a) => a.properties.icao24 === icao24);
      if (!f) return;
      const [lon, lat] = f.geometry.coordinates;
      map.flyTo([lat, lon], Math.max(map.getZoom(), 11), { duration: 0.6 });
    },
    [map, aircraft],
  );
  const flyToZone = useCallback(
    (zone: ZoneFeature) => {
      if (!map) return;
      try {
        const bounds = L.geoJSON(zone as unknown as GeoJSON.Feature).getBounds();
        if (bounds.isValid()) map.flyToBounds(bounds.pad(0.25), { duration: 0.6, maxZoom: 12 });
      } catch {
        /* a zone with no drawable geometry just doesn't move the map */
      }
    },
    [map],
  );

  // The map's container changes width when a panel opens/closes; Leaflet needs
  // to be told once the layout has settled.
  useEffect(() => {
    if (!map) return;
    const id = window.setTimeout(() => map.invalidateSize(), 60);
    return () => window.clearTimeout(id);
  }, [panel, map]);

  // Track pan/zoom so the "in view" list follows the map.
  useEffect(() => {
    if (!map) return;
    const bump = () => setViewTick((t) => t + 1);
    map.on("moveend", bump);
    map.on("zoomend", bump);
    bump();
    return () => {
      map.off("moveend", bump);
      map.off("zoomend", bump);
    };
  }, [map]);

  // Aircraft currently inside the map view — what the search panel lists when
  // the query is empty. Mirrors the map: respects the type filter and is capped
  // so a busy sky stays scrollable.
  const { aircraftInView, inViewTotal } = useMemo(() => {
    if (!map) return { aircraftInView: [] as AircraftFeature[], inViewTotal: 0 };
    const bounds = map.getBounds();
    const pass = aircraftFilter ?? (() => true);
    const list = aircraft.filter((f) => {
      if (!pass(f)) return false;
      const [lon, lat] = f.geometry.coordinates;
      return bounds.contains([lat, lon]);
    });
    list.sort((a, b) => {
      const an = (a.properties.callsign || a.properties.icao24).trim();
      const bn = (b.properties.callsign || b.properties.icao24).trim();
      return an.localeCompare(bn);
    });
    return { aircraftInView: list.slice(0, IN_VIEW_CAP), inViewTotal: list.length };
    // viewTick is a dependency on purpose: it changes on every pan/zoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, aircraft, aircraftFilter, viewTick]);

  const toggle = (p: Exclude<Panel, null>) => setPanel((cur) => (cur === p ? null : p));

  return (
    <div className="map-page">
      <nav className="map-rail">
        <button
          type="button"
          className={`map-rail-btn ${panel === "search" ? "active" : ""}`}
          onClick={() => toggle("search")}
          aria-pressed={panel === "search"}
          aria-label="Search"
          title="Search"
        >
          <SearchIcon />
        </button>
        <button
          type="button"
          className={`map-rail-btn ${panel === "filters" ? "active" : ""}`}
          onClick={() => toggle("filters")}
          aria-pressed={panel === "filters"}
          aria-label="Filters"
          title="Filters"
        >
          <GearIcon />
        </button>
      </nav>

      {panel === "search" && (
        <aside className="map-panel">
          <div className="map-panel-body map-panel-body--search">
            <h2 className="map-panel-title">Search</h2>
            <MapSearch
              aircraft={aircraft}
              zones={zones}
              aircraftInView={aircraftInView}
              inViewTotal={inViewTotal}
              onPickAircraft={flyToAircraft}
              onPickZone={flyToZone}
            />
          </div>
        </aside>
      )}

      {panel === "filters" && (
        <aside className="map-panel">
          <div className="map-panel-body">
            <h2 className="map-panel-title">Filters</h2>

            <section className="map-filter">
              <h3>Aircraft type</h3>
              {AIRCRAFT_KINDS.map((k) => (
                <label key={k.key} className="map-filter-row">
                  <input
                    type="checkbox"
                    checked={kindOn[k.key]}
                    onChange={(e) => setKindOn((s) => ({ ...s, [k.key]: e.target.checked }))}
                  />
                  <span className="swatch" style={{ background: k.color }} />
                  <span className="map-filter-label">{k.label}</span>
                  <span className="map-filter-count">{kindCounts[k.key]}</span>
                </label>
              ))}
            </section>

            <section className="map-filter">
              <h3>Detections</h3>
              {OVERLAYS.map((o) => (
                <label key={o.key} className="map-filter-row">
                  <input
                    type="checkbox"
                    checked={on[o.key]}
                    onChange={(e) => setOn((s) => ({ ...s, [o.key]: e.target.checked }))}
                  />
                  <span className="swatch" style={{ background: o.color }} />
                  <span className="map-filter-label">{o.label}</span>
                  <span className="map-filter-count">
                    {data[o.key] ? data[o.key]!.length : ""}
                  </span>
                </label>
              ))}
            </section>
          </div>
        </aside>
      )}

      <div className="map-canvas">
        <MapView style={{ height: "100%" }} onReady={setMap} aircraftFilter={aircraftFilter}>
          {OVERLAYS.map((o) => {
            if (!on[o.key] || !data[o.key]) return null;
            // A team that has built its own overlay renders that instead of the
            // generic dot. Kept as a lookup so each team owns its own file and
            // three teams are not editing one block.
            const Own = TEAM_OVERLAYS[o.key];
            return Own ? (
              <Own key={o.key} detections={data[o.key]!} />
            ) : (
              <DetectionOverlay key={o.key} detections={data[o.key]!} color={o.color} />
            );
            // Proximity finds pairs, so it draws its own overlay (a line between
            // the two aircraft); the others are one-aircraft findings, so a dot.
            const Overlay = o.key === "proximity" ? ProximityOverlay : DetectionOverlay;
            return <Overlay key={o.key} detections={data[o.key]!} color={o.color} />;
          })}
        </MapView>

        <div className="map-status">
          {error
            ? `API unavailable — ${error}`
            : `${aircraft.length} aircraft${
                lastUpdated ? ` · updated ${lastUpdated.toLocaleTimeString()}` : ""
              }`}
        </div>
      </div>
    </div>
  );
}
