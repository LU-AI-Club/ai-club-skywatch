// Deliverable 3: the no-fly-zone overlay on the shared /map.
//
// Until now /map drew NFZ detections with the generic overlay: an orange dot
// and a popup reading "skywatch.no_fly_zone, severity, confidence". That says
// something happened, but not the one thing a no-fly-zone finding is about:
// WHICH airspace, and how the aircraft got into it. Next to the spoofing
// overlay, which draws tracks, the NFZ layer was the only one with no shapes.
//
// This draws, for the detections in the map's window:
//   - every zone the live detector loads, faint, so you can see where the
//     airspace is even when it is quiet; zones with an incursion are filled in;
//   - for each incursion, the stretch of track the detector counted as inside
//     (cut by its own start/end time, see nfz/evidence.ts), plus a marker at
//     the detector's peak report, sized by severity.
//
// Tracks are fetched only for the incursions on screen, never for the whole sky.
import { useEffect, useMemo, useRef, useState } from "react";
import * as L from "leaflet";
import { useLeafletMap } from "../../map/mapContext";
import { fetchJSON } from "../../api/client";
import type { Detection } from "../../api/types";
import type { TrackPoint } from "../caseMap/hooks";
import { inZoneStretch } from "../nfz/evidence";
import {
  escapeHtml,
  fmtAltBand,
  fmtDuration,
  meta,
  useAirspace,
  zoneColor,
  zoneIdOf,
  zoneNameOf,
  zoneTypeOf,
} from "../nfz/zones";

const MAX_TRACKS = 25;
const RADIUS: Record<string, number> = { critical: 10, high: 9, medium: 7, low: 6, info: 5 };

interface Track {
  points: TrackPoint[];
  latlngs: [number, number][];
}

function hexOf(entityId: string): string {
  return entityId.includes(":") ? entityId.split(":").pop()! : entityId;
}

export function NoFlyZoneOverlay({ detections }: { detections: Detection[] }) {
  const map = useLeafletMap();
  const { zones } = useAirspace();
  const [tracks, setTracks] = useState<Record<string, Track>>({});
  const requested = useRef<Set<string>>(new Set());

  const hits = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of detections) m.set(zoneIdOf(d), (m.get(zoneIdOf(d)) ?? 0) + 1);
    return m;
  }, [detections]);

  // One track request per aircraft, newest incursions first, capped.
  useEffect(() => {
    const ids = Array.from(new Set(detections.map((d) => d.entity_id).filter(Boolean))).slice(0, MAX_TRACKS);
    for (const id of ids) {
      if (requested.current.has(id)) continue;
      requested.current.add(id);
      fetchJSON<{ features: Array<{ geometry: { coordinates: [number, number][] }; properties: { points: TrackPoint[] } }> }>(
        "/observations/tracks",
        { entity_id: hexOf(id), lookback_hours: 24 },
      )
        .then((fc) => {
          const f = fc.features?.[0];
          const latlngs = (f?.geometry?.coordinates ?? []).map(([lon, lat]) => [lat, lon] as [number, number]);
          setTracks((t) => ({ ...t, [id]: { points: f?.properties?.points ?? [], latlngs } }));
        })
        .catch(() => requested.current.delete(id)); // try again on the next refresh
    }
  }, [detections]);

  // The airspace, under everything else.
  useEffect(() => {
    if (!map || !zones.length) return;
    const layer = L.geoJSON(zones as unknown as GeoJSON.Feature[], {
      style: (f) => {
        const p = (f as unknown as { properties: { zone_type: string; zone_id: string; activation?: string } }).properties;
        const color = zoneColor(p.zone_type);
        const hot = (hits.get(p.zone_id) ?? 0) > 0;
        return {
          color,
          weight: hot ? 2 : 1,
          opacity: hot ? 0.95 : 0.45,
          fillColor: color,
          fillOpacity: hot ? 0.2 : 0.04,
          dashArray: p.activation === "ALWAYS" ? undefined : "5 4",
        };
      },
      onEachFeature: (f, lyr) => {
        const p = (f as unknown as { properties: Parameters<typeof fmtAltBand>[0] }).properties;
        const n = hits.get(p.zone_id) ?? 0;
        lyr.bindTooltip(
          `<b>${escapeHtml(p.zone_id)}</b> · ${escapeHtml(p.zone_type)}<br/>${escapeHtml(fmtAltBand(p))}` +
            (n ? `<br/>${n} incursion${n === 1 ? "" : "s"}` : ""),
          { sticky: true },
        );
      },
    }).addTo(map);
    layer.bringToBack();
    return () => {
      layer.remove();
    };
  }, [map, zones, hits]);

  // Each incursion: the stretch inside, and a marker at the peak report.
  useEffect(() => {
    if (!map) return;
    const layer = L.layerGroup().addTo(map);
    for (const d of detections) {
      const color = zoneColor(zoneTypeOf(d));
      const ex = meta(d).extras ?? {};
      const fact = meta(d).explanation_facts?.[0];
      const popup =
        `<b>${escapeHtml(d.entity_id)}</b> in ${escapeHtml(zoneNameOf(d))} (${escapeHtml(zoneTypeOf(d))})<br/>` +
        `${escapeHtml(d.severity)} · ` +
        (typeof ex.altitude_ft === "number" ? `${Math.round(ex.altitude_ft).toLocaleString()} ft · ` : "") +
        `inside ${escapeHtml(fmtDuration(typeof d.duration_seconds === "number" ? d.duration_seconds : null))}` +
        (fact ? `<br/><span style="opacity:.8">${escapeHtml(fact)}</span>` : "") +
        `<br/><a href="/no-fly-zone">Open on the No-fly zone page →</a>`;

      const t = tracks[d.entity_id];
      const stretch = t ? inZoneStretch(t.points, t.latlngs, d.temporal_bounds_start, d.temporal_bounds_end) : [];
      if (stretch.length > 1) {
        L.polyline(stretch, { color: "#ef4444", weight: 3.5, opacity: 0.9 }).bindPopup(popup).addTo(layer);
      }
      if (typeof d.latitude === "number" && typeof d.longitude === "number") {
        L.circleMarker([d.latitude, d.longitude], {
          radius: RADIUS[String(d.severity).toLowerCase()] ?? 6,
          color: "#0a0a0c",
          weight: 1.5,
          fillColor: color,
          fillOpacity: 0.95,
          className: d.temporal_bounds_end == null ? "nfz-pulse" : undefined,
        })
          .bindPopup(popup)
          .addTo(layer);
      }
    }
    return () => {
      layer.remove();
    };
  }, [map, detections, tracks]);

  return null;
}
