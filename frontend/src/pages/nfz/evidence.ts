// Reading the "why" out of a no-fly-zone detection, for every place that shows
// one: the page's detail panel, the /cases scenario map, and the /map overlay.
//
// One rule throughout: DISPLAY what the detector wrote, never re-judge it. The
// detector already decided the aircraft was inside, measured how deep, and
// wrote the explanation. Everything here only reads those stored fields. The
// zone's published limits (floor, ceiling, schedule) come from the same GeoJSON
// the detector loaded, and are shown next to the detector's own numbers.
import type { Detection } from "../../api/types";
import type { TrackPoint } from "../caseMap/hooks";
import { meta } from "./zones";

/**
 * Confidence in words as well as a number (Week 15, Item 3).
 *
 * For NFZ, confidence is how strong the evidence is that the aircraft was
 * inside an ACTIVE zone (activation x position x altitude, see the detector's
 * README). It is not how dangerous the flight was. That is severity's job, so
 * the phrases only talk about evidence.
 */
export function confidencePhrase(confidence: unknown): string | null {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return null;
  if (confidence >= 0.9) return "Strong evidence it was inside an active zone";
  if (confidence >= 0.7) return "Good evidence, with some doubt about position or altitude";
  if (confidence >= 0.5) return "Moderate evidence: the zone may not have been active, or the position is uncertain";
  return "Weak evidence: may be position error rather than a real incursion";
}

/** The plain-English name of the rule that fired, with its code. */
export function ruleName(d: Detection): string {
  return d.detection_type === "restricted_airspace_incursion"
    ? "Restricted airspace incursion"
    : String(d.detection_type ?? "Detection");
}

/** The rules + airspace version this was judged by, e.g. nfz-rules-0.1.0+sua-2026-08-07. */
export function rulesVersion(d: Detection): string | null {
  const m = meta(d) as Record<string, unknown>;
  return typeof m.baseline_or_model_version === "string" ? m.baseline_or_model_version : null;
}

/** The evidence references, as the detector recorded them (entry, zone, peak, exit). */
export function evidenceRefs(d: Detection): string[] {
  const ev = d.evidence;
  if (!Array.isArray(ev)) return [];
  return ev
    .map((e) => (e && typeof e === "object" ? (e as Record<string, unknown>).source_ref : null))
    .filter((r): r is string => typeof r === "string");
}

export interface Lineage {
  system: string | null;
  sourceRef: string | null;
  steps: { name: string; transform: string | null; version: string | null; at: string | null }[];
}

export function lineageOf(d: Detection): Lineage {
  const p = d.provenance;
  if (!p || typeof p !== "object") return { system: null, sourceRef: null, steps: [] };
  const rec = p as Record<string, unknown>;
  const chain = Array.isArray(rec.processing_chain) ? rec.processing_chain : [];
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    system: str(rec.source_system),
    sourceRef: str(rec.raw_source_ref),
    steps: chain.map((s, i) => {
      const step = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
      return {
        name: str(step.step_name) ?? `step ${i + 1}`,
        transform: str(step.transform_id),
        version: str(step.transform_version),
        at: str(step.timestamp),
      };
    }),
  };
}

/** Set by scripts/add_no_fly_zone_detections.py; absent on live detections. */
export function demoScenario(d: Detection): { name: string; narrative: string | null } | null {
  const m = meta(d) as Record<string, unknown>;
  if (typeof m.demo_scenario !== "string") return null;
  return {
    name: m.demo_scenario,
    narrative: typeof m.demo_narrative === "string" ? m.demo_narrative : null,
  };
}

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * The part of the track the detector counted as inside the zone.
 *
 * Taken from the detection's own temporal bounds (when the incursion started
 * and ended), NOT from testing each point against the polygon on the page. The
 * detector already made that call with its altitude band, schedule and
 * position-uncertainty rules, and a second point-in-polygon test here could
 * disagree with it. One report of overlap is kept on each side where there is
 * one, so the stretch visibly crosses the boundary instead of starting just
 * inside it.
 *
 * An ongoing incursion has no end yet; its stretch runs to the latest report.
 */
export function inZoneStretch(
  points: TrackPoint[],
  latlngs: [number, number][],
  startIso: string | null | undefined,
  endIso: string | null | undefined,
): [number, number][] {
  const start = ms(startIso);
  if (start === null || points.length !== latlngs.length) return [];
  const end = ms(endIso) ?? Number.POSITIVE_INFINITY;
  const inside: number[] = [];
  points.forEach((p, i) => {
    const t = ms(p.observed_at);
    if (t !== null && t >= start && t <= end) inside.push(i);
  });
  if (!inside.length) return [];
  const from = Math.max(0, inside[0] - 1);
  const to = Math.min(latlngs.length - 1, inside[inside.length - 1] + 1);
  return latlngs.slice(from, to + 1);
}
