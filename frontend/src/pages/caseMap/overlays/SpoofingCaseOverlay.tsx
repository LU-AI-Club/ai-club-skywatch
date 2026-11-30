// ──────────────────────────────────────────────────────────────────────────
// SPOOFING TEAM — the case-map overlay.
//
// The starter drew a dot where the detection happened. For spoofing that is
// the least informative half of the picture: our findings are never about a
// *place*, they are about a stretch of flying that does not add up. A teleport
// is two fixes impossibly far apart; a speed lie is a run of fixes that
// disagree with what the aircraft claimed. One dot shows neither.
//
// So this draws the aircraft's track and paints **the part the detector
// objected to** in red, leaving the rest muted. The red stretch is the finding.
//
// Everything is read from the detection. The detector decided which fixes were
// anomalous when it set `temporal_bounds`; this file shows that decision and
// never re-derives it from the track — two versions of the truth is worse than
// a plainer picture.
// ──────────────────────────────────────────────────────────────────────────
import { useEffect } from "react";
import * as L from "leaflet";
import type { CaseOverlayProps } from "../../caseTypes";
import { useAircraftTrack, useCaseLayer, type TrackPoint } from "../hooks";

const QUIET = "#6b5f8a"; // the track as flown — present, not shouting
const ALERT = "#ef4444"; // the stretch the detector objected to

const RULE_NAMES: Record<string, string> = {
  speed_delta_v1: "Speed disagreement",
  turn_rate_v1: "Impossible turn",
  vrate_delta_v1: "Climb rate disagreement",
  teleport_v1: "Teleport",
  subterrain_v1: "Below the terrain",
  nic_floor_v1: "Navigation integrity collapse",
  identity_drift_v1: "Callsign drift",
  coexistence_v1: "Two places at once",
  pingpong_v1: "Position ping-pong",
  reappear_v1: "Impossible reappearance",
  registry_mismatch_v1: "Registry mismatch",
};

type Row = CaseOverlayProps["row"];

function meta(row: Row): Record<string, unknown> {
  const m = row.metadata;
  return m && typeof m === "object" ? (m as Record<string, unknown>) : {};
}

function gateOf(row: Row): string {
  const g = meta(row).gate;
  return typeof g === "string" ? g : (row.detection_type ?? "detection");
}

/** The measured value against the limit it broke, in the detector's own units. */
function measurement(row: Row): string | null {
  const e = meta(row).event;
  if (!e || typeof e !== "object") return null;
  const ev = e as Record<string, unknown>;
  const measured = typeof ev.measured === "number" ? ev.measured : null;
  const threshold = typeof ev.threshold === "number" ? ev.threshold : null;
  if (measured === null || threshold === null) return null;
  const unit = typeof ev.unit === "string" ? ev.unit : "";
  const fmt = (n: number) => (Math.abs(n) < 10 ? n.toFixed(1) : Math.round(n).toLocaleString());
  return `${fmt(measured)} against a limit of ${fmt(threshold)} ${unit}`.trim();
}

function firstFact(row: Row): string | null {
  const f = meta(row).explanation_facts;
  if (!Array.isArray(f)) return null;
  return f.find((x): x is string => typeof x === "string") ?? null;
}

function msOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * The fixes the detector flagged, as a drawable run.
 *
 * `temporal_bounds` is the window the detector objected to, so that window is
 * the answer. One fix of overlap is included on each side where one exists,
 * because a jump is only visible as the *line between* two fixes: a teleport
 * whose run began at the arrival point would draw a single dot and no jump.
 */
function flaggedRun(
  points: TrackPoint[],
  latlngs: [number, number][],
  startMs: number | null,
  endMs: number | null,
): [number, number][] {
  if (startMs === null || points.length !== latlngs.length) return [];
  const until = endMs ?? startMs;

  const inside: number[] = [];
  points.forEach((p, i) => {
    const t = msOf(p.observed_at);
    if (t !== null && t >= startMs && t <= until) inside.push(i);
  });
  if (inside.length === 0) return [];

  const from = Math.max(0, inside[0] - 1);
  const to = Math.min(latlngs.length - 1, inside[inside.length - 1] + 1);
  return latlngs.slice(from, to + 1);
}

export function SpoofingCaseOverlay({ row }: CaseOverlayProps) {
  const layer = useCaseLayer();
  const track = useAircraftTrack(row.entity_id);

  useEffect(() => {
    if (!layer) return;

    const gate = gateOf(row);
    const title = RULE_NAMES[gate] ?? gate;
    const detail = measurement(row);
    const fact = firstFact(row);
    const popup =
      `<b>${title}</b><br/><code>${gate}</code><br/>` +
      `${row.entity_id} &middot; ${row.severity}` +
      (detail ? `<br/>${detail}` : "") +
      (fact ? `<br/><span style="opacity:.8">${fact}</span>` : "");

    const latlngs = track?.latlngs ?? [];
    const points = track?.points ?? [];

    // 1. The track as flown, muted — context for the red.
    if (latlngs.length > 1) {
      L.polyline(latlngs, { color: QUIET, weight: 2, opacity: 0.55 }).addTo(layer);

      // Where it is now. Hollow, so it does not read as a second finding.
      L.circleMarker(latlngs[latlngs.length - 1], {
        radius: 4,
        color: QUIET,
        weight: 2,
        fillOpacity: 0,
      })
        .bindTooltip("latest position", { direction: "top" })
        .addTo(layer);
    }

    // 2. The stretch the detector objected to. This is the finding.
    const flagged = flaggedRun(
      points,
      latlngs,
      msOf(row.temporal_bounds_start),
      msOf(row.temporal_bounds_end),
    );
    if (flagged.length > 1) {
      L.polyline(flagged, { color: ALERT, weight: 4, opacity: 0.95 })
        .bindPopup(popup)
        .addTo(layer);

      // Both ends of the bad stretch, so a two-fix jump reads as a jump rather
      // than as a line that happens to be red.
      for (const end of [flagged[0], flagged[flagged.length - 1]]) {
        L.circleMarker(end, {
          radius: 5,
          color: ALERT,
          weight: 2,
          fillColor: ALERT,
          fillOpacity: 0.9,
        }).addTo(layer);
      }
    }

    // 3. The detection's own position, when it has one.
    //
    //    Identity findings deliberately carry none — "this address broadcast
    //    two callsigns" did not happen anywhere in particular — so nothing is
    //    drawn for them here. Inventing a marker at the map's centre would put
    //    a finding somewhere it did not occur, which is worse than an empty
    //    map: the detail panel beside this one already explains the finding.
    if (typeof row.latitude === "number" && typeof row.longitude === "number") {
      L.circleMarker([row.latitude, row.longitude], {
        radius: 10,
        color: ALERT,
        weight: 2,
        fillColor: ALERT,
        fillOpacity: 0.2,
      })
        .bindPopup(popup)
        .addTo(layer);
    }
  }, [layer, row, track]);

  return null;
}
