// ──────────────────────────────────────────────────────────────────────────
// PROXIMITY TEAM — our case-map overlay. Week 15, Item 4.
//
// Every other detector's case is about ONE aircraft, so the shared starter
// draws one track and a ring. Ours is about a PAIR, and the finding is the
// *gap between them* — a single ring says nothing about that.
//
// So: draw both tracks, mark where each aircraft was at the moment the
// detector evaluated them, and draw the line between those two points
// labelled with the predicted miss. The picture then carries the finding on
// its own, without the reader having to decode a dot.
//
// Nothing here recomputes geometry. The separation, the altitude gap and the
// time to closest approach are read off the row exactly as the detector
// wrote them.
// ──────────────────────────────────────────────────────────────────────────
import { useEffect } from "react";
import * as L from "leaflet";
import { useLeafletMap } from "../../../map/mapContext";
import type { CaseOverlayProps } from "../../caseTypes";
import { DefaultCaseOverlay } from "../DefaultCaseOverlay";
import { useCaseLayer, useAircraftTrack, type AircraftTrack } from "../hooks";

const TRACK_A = "#22d3ee"; // first aircraft's path
const TRACK_B = "#a78bfa"; // second aircraft's path, so the two read apart
const PAIR_LINE = "#f97316"; // the gap between them: the finding itself

// A fix further than this from the evaluation moment is not "where the
// aircraft was" any more — at 450 kt, 60 s is 7.5 nm. The poller samples every
// few seconds, so a real pair always has a fix well inside this.
const MAX_FIX_GAP_S = 60;

interface EvidenceLike {
  evidence_type?: string;
  timestamp?: string;
}

function members(row: CaseOverlayProps["row"]): [string, string] | null {
  const ids = row.member_entity_ids;
  return Array.isArray(ids) && ids.length === 2 ? [String(ids[0]), String(ids[1])] : null;
}

// The moment the pair was evaluated. t_cpa_seconds is measured from here and
// the row's own lat/lon is the midpoint at this instant, so it is the time to
// match the tracks against. temporal_bounds_start is the alert's cooldown
// period and can begin up to a period earlier, so it is only a fallback.
function evaluatedAt(row: CaseOverlayProps["row"]): Date {
  const evidence = Array.isArray(row.evidence) ? (row.evidence as EvidenceLike[]) : [];
  const cpa = evidence.find((e) => e.evidence_type === "predicted_closest_approach");
  return new Date(cpa?.timestamp ?? row.temporal_bounds_start);
}

function fixNearest(track: AircraftTrack | null, at: Date): [number, number] | null {
  if (!track) return null;
  let best: [number, number] | null = null;
  let bestGap = Infinity;
  track.points.forEach((point, index) => {
    const gap = Math.abs(new Date(point.observed_at).getTime() - at.getTime());
    const latlng = track.latlngs[index];
    if (gap < bestGap && latlng) {
      best = latlng;
      bestGap = gap;
    }
  });
  return bestGap <= MAX_FIX_GAP_S * 1000 ? best : track.latest;
}

function num(value: unknown, digits: number): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
}

export function ProximityCaseOverlay(props: CaseOverlayProps) {
  const { row } = props;
  const map = useLeafletMap();
  const layer = useCaseLayer();

  // Hooks cannot be called conditionally, so both run every render and take
  // null when this row has no pair — useAircraftTrack returns null for that.
  const pair = members(row);
  const trackA = useAircraftTrack(pair?.[0] ?? null);
  const trackB = useAircraftTrack(pair?.[1] ?? null);

  useEffect(() => {
    if (!map || !layer || !pair) return;
    layer.clearLayers();

    const at = evaluatedAt(row);
    const frame: L.LatLngExpression[] = [];

    // Both paths, in two colours so the reader can tell which is which.
    for (const [track, color, id] of [
      [trackA, TRACK_A, pair[0]],
      [trackB, TRACK_B, pair[1]],
    ] as const) {
      if (!track?.latlngs.length) continue;
      L.polyline(track.latlngs, { color, weight: 2, opacity: 0.85 }).addTo(layer);
      frame.push(...track.latlngs);
    }

    const a = fixNearest(trackA, at);
    const b = fixNearest(trackB, at);

    if (a && b) {
      // The finding: both aircraft at the evaluated moment and the gap
      // between them, labelled with what the detector predicted.
      const label =
        `${num(row.predicted_horizontal_nm, 2)} nm · ` +
        `${num(row.predicted_vertical_ft, 0)} ft · ` +
        `${num(row.t_cpa_seconds, 0)} s to CPA`;

      L.polyline([a, b], { color: PAIR_LINE, weight: 3, opacity: 0.95, dashArray: "6 4" })
        .bindTooltip(label, { permanent: true, direction: "center", className: "proximity-label" })
        .addTo(layer);

      for (const [point, color, id] of [
        [a, TRACK_A, pair[0]],
        [b, TRACK_B, pair[1]],
      ] as const) {
        L.circleMarker(point, {
          radius: 6,
          color,
          weight: 2,
          fillColor: "#0a0a0c",
          fillOpacity: 1,
        })
          .bindTooltip(id, { direction: "top" })
          .addTo(layer);
      }
      frame.push(a, b);
    } else if (row.latitude != null && row.longitude != null) {
      // One or both aircraft have aged out of the observation window. Fall
      // back to the midpoint the detector recorded rather than drawing
      // nothing — the case is still real, we just cannot show the geometry.
      L.circleMarker([row.latitude, row.longitude], {
        radius: 11,
        color: PAIR_LINE,
        weight: 2,
        fill: false,
      })
        .bindTooltip("predicted closest approach (tracks unavailable)", { direction: "top" })
        .addTo(layer);
      frame.push([row.latitude, row.longitude]);
    }

    if (frame.length === 1) {
      map.setView(frame[0], 12);
    } else if (frame.length > 1) {
      map.fitBounds(L.latLngBounds(frame).pad(0.3), { maxZoom: 13 });
    }
  }, [map, layer, row, trackA, trackB, pair]);

  // A row with no pair is not a proximity finding we can draw — let the shared
  // starter handle it rather than showing a blank map.
  if (!pair) return <DefaultCaseOverlay {...props} />;
  return null;
}
