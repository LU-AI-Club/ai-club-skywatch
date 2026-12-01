// ──────────────────────────────────────────────────────────────────────────
// NO-FLY-ZONE TEAM — the case-map overlay (Week 15, Item 4).
//
// The starter drew the aircraft's track and a ring where the detector fired.
// For a no-fly-zone finding that leaves out the most important part: the zone.
// "An aircraft was here" means nothing until you can see the airspace it was
// not supposed to be in.
//
// So this draws:
//   1. the zone polygon this incursion is in, shaded in its type's color and
//      matched on `row.zone_id`. The geometry comes from the airspace GeoJSON
//      in public/airspace/, the same two files the live detector loads;
//   2. the aircraft's track, muted;
//   3. in red, the stretch the detector counted as INSIDE, with entry and
//      exit marked.
//
// The red stretch is cut by the detection's own start/end time, not by
// testing points against the polygon here. The detector already decided what
// counted (altitude band, schedule, position uncertainty); a second test on
// the page could disagree with it. See inZoneStretch in nfz/evidence.ts.
// ──────────────────────────────────────────────────────────────────────────
import { useEffect, useMemo, useRef } from "react";
import * as L from "leaflet";
import { useLeafletMap } from "../../../map/mapContext";
import type { CaseOverlayProps } from "../../caseTypes";
import { useAircraftTrack, useCaseLayer } from "../hooks";
import { inZoneStretch } from "../../nfz/evidence";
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
} from "../../nfz/zones";

const QUIET = "#94a3b8"; // the track as flown: context, not the finding
const ALERT = "#ef4444"; // the part that counted as inside

export function NoFlyZoneCaseOverlay({ row }: CaseOverlayProps) {
  const map = useLeafletMap();
  const layer = useCaseLayer();
  const track = useAircraftTrack(row.entity_id);
  const { zones } = useAirspace();
  const zone = useMemo(() => zones.find((z) => z.properties.zone_id === zoneIdOf(row)), [zones, row]);
  // Frame once per case, after the zone and track have arrived, so a later
  // refresh does not yank the view back while someone is panning.
  const framedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!map || !layer) return;
    layer.clearLayers();
    const frame: L.LatLngBounds[] = [];

    const ex = meta(row).extras ?? {};
    const color = zoneColor(zoneTypeOf(row));
    const popup =
      `<b>${escapeHtml(zoneNameOf(row))}</b> · ${escapeHtml(zoneTypeOf(row))}<br/>` +
      `${escapeHtml(row.entity_id)} · ${escapeHtml(row.severity)}<br/>` +
      (typeof ex.altitude_ft === "number" ? `${Math.round(ex.altitude_ft).toLocaleString()} ft` : "") +
      (zone ? ` in a ${escapeHtml(fmtAltBand(zone.properties))} zone` : "") +
      `<br/>inside for ${escapeHtml(fmtDuration(typeof row.duration_seconds === "number" ? row.duration_seconds : null))}`;

    // 1. The zone.
    if (zone) {
      const shape = L.geoJSON(zone as unknown as GeoJSON.Feature, {
        style: {
          color,
          weight: 2,
          fillColor: color,
          fillOpacity: 0.18,
          dashArray: zone.properties.activation === "ALWAYS" ? undefined : "5 4",
        },
      })
        .bindTooltip(`${escapeHtml(zone.properties.zone_id)} · ${escapeHtml(fmtAltBand(zone.properties))}`, {
          sticky: true,
        })
        .addTo(layer);
      frame.push(shape.getBounds());
    }

    // 2. The track as flown.
    const latlngs = track?.latlngs ?? [];
    if (latlngs.length > 1) {
      L.polyline(latlngs, { color: QUIET, weight: 2, opacity: 0.6 }).addTo(layer);
    }

    // 3. The stretch that counted as inside: the finding.
    const stretch = inZoneStretch(track?.points ?? [], latlngs, row.temporal_bounds_start, row.temporal_bounds_end);
    if (stretch.length > 1) {
      L.polyline(stretch, { color: ALERT, weight: 4, opacity: 0.95 }).bindPopup(popup).addTo(layer);
      L.circleMarker(stretch[0], { radius: 5, color: ALERT, fillColor: ALERT, fillOpacity: 1, weight: 2 })
        .bindTooltip("entered", { direction: "top" })
        .addTo(layer);
      L.circleMarker(stretch[stretch.length - 1], { radius: 5, color: ALERT, fillOpacity: 0, weight: 2 })
        .bindTooltip(row.temporal_bounds_end ? "left" : "latest report (still inside)", { direction: "top" })
        .addTo(layer);
      frame.push(L.latLngBounds(stretch));
    } else if (row.latitude != null && row.longitude != null) {
      // No track in range (e.g. an old detection): fall back to where the
      // detector put its peak report, so the case still shows something real.
      L.circleMarker([row.latitude, row.longitude], { radius: 9, color: ALERT, weight: 2, fillOpacity: 0.2 })
        .bindPopup(popup)
        .addTo(layer);
      frame.push(L.latLngBounds([[row.latitude, row.longitude]]));
    }

    // Frame the zone and the stretch together: P-56 is a mile across, a MOA
    // is thirty, and a fixed zoom would show one of them badly.
    const key = `${row.detection_id}:${zone ? 1 : 0}:${stretch.length > 1 ? 1 : 0}`;
    if (frame.length && framedFor.current !== key) {
      framedFor.current = key;
      const bounds = frame.reduce((acc, b) => acc.extend(b), L.latLngBounds(frame[0].getSouthWest(), frame[0].getNorthEast()));
      map.fitBounds(bounds.pad(0.15), { maxZoom: 13 });
    }
  }, [map, layer, track, zone, row]);

  return null;
}
