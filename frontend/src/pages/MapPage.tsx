// The shared map page: live aircraft plus per-detector overlay modes you can
// toggle on and off. Each overlay reads its detector's endpoint and plots a
// point per detection. This page is platform-owned (shared design); the three
// detector dashboards are each team's own.
//
// A collapsible left sidebar holds the controls: search (aircraft + no-fly
// zones, picking one flies the map there), an aircraft-type filter, and the
// detector overlay toggles.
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
  AIRCRAFT_TYPES,
  classifyAircraft,
  type AircraftType,
} from "../api/aircraftType";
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

const SINCE_HOURS = 2;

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

export function MapPage() {
  const [collapsed, setCollapsed] = useState(false);
  const [map, setMap] = useState<L.Map | null>(null);
  // Bumped whenever the map is panned/zoomed, so the "in view" list recomputes.
  const [viewTick, setViewTick] = useState(0);
  const [on, setOn] = useState<Record<OverlayKey, boolean>>({
    spoofing: true,
    proximity: true,
    "no-fly-zone": true,
  });
  // Aircraft-type filter: every type shown until the user unticks one.
  const [typeOn, setTypeOn] = useState<Record<AircraftType, boolean>>({
    airliner: true,
    private: true,
    helicopter: true,
    other: true,
  });

  const { aircraft, lastUpdated, error } = useObservations();
  const { zones } = useAirspace();

  // All three always fetch (cheap); overlays render only when toggled on.
  // 2 h while the proximity overlay is in development: recent detections still
  // have both aircraft in the live feed. Was 24 h.
  const spoofing = useSpoofingDetections({ since_hours: SINCE_HOURS });
  const proximity = useProximityDetections({ since_hours: SINCE_HOURS });
  const noFlyZone = useNoFlyZoneDetections({ since_hours: SINCE_HOURS });
  const data: Record<OverlayKey, Detection[] | null> = {
    spoofing: spoofing.data,
    proximity: proximity.data,
    "no-fly-zone": noFlyZone.data,
  };

  // Count aircraft per type for the filter labels.
  const typeCounts = useMemo(() => {
    const counts: Record<AircraftType, number> = {
      airliner: 0,
      private: 0,
      helicopter: 0,
      other: 0,
    };
    for (const f of aircraft) counts[classifyAircraft(f.properties)]++;
    return counts;
  }, [aircraft]);

  // When every type is on we pass no filter at all (show everything); otherwise
  // the map draws only the enabled types.
  const allTypesOn = AIRCRAFT_TYPES.every((t) => typeOn[t.key]);
  const aircraftFilter = useMemo(
    () =>
      allTypesOn
        ? undefined
        : (f: AircraftFeature) => typeOn[classifyAircraft(f.properties)],
    [allTypesOn, typeOn],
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

  // The map's container changes width when the sidebar opens/closes; Leaflet
  // needs to be told once the CSS transition has finished.
  useEffect(() => {
    if (!map) return;
    const id = window.setTimeout(() => map.invalidateSize(), 220);
    return () => window.clearTimeout(id);
  }, [collapsed, map]);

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

  // Aircraft currently inside the map view — what the search box lists when the
  // query is empty. Mirrors the map: it respects the type filter (so it matches
  // the visible markers) and is capped so a busy sky stays scrollable.
  const IN_VIEW_CAP = 100;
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

  return (
    <div className={`map-page ${collapsed ? "is-collapsed" : ""}`}>
      <button
        type="button"
        className="map-sidebar-toggle"
        onClick={() => setCollapsed((c) => !c)}
        aria-expanded={!collapsed}
        title={collapsed ? "Show controls" : "Hide controls"}
      >
        {collapsed ? "›" : "‹"}
      </button>

      <aside className="map-sidebar" aria-hidden={collapsed}>
        <div className="map-sidebar-body">
          <h2 className="map-sidebar-title">Controls</h2>

          <MapSearch
            aircraft={aircraft}
            zones={zones}
            aircraftInView={aircraftInView}
            inViewTotal={inViewTotal}
            onPickAircraft={flyToAircraft}
            onPickZone={flyToZone}
          />

          <section className="map-filter">
            <h3>Aircraft type</h3>
            {AIRCRAFT_TYPES.map((t) => (
              <label key={t.key} className="map-filter-row">
                <input
                  type="checkbox"
                  checked={typeOn[t.key]}
                  onChange={(e) => setTypeOn((s) => ({ ...s, [t.key]: e.target.checked }))}
                />
                <span className="swatch" style={{ background: t.color }} />
                <span className="map-filter-label">{t.label}</span>
                <span className="map-filter-count">{typeCounts[t.key]}</span>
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
