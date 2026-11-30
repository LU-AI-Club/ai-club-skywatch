// Week 15, Item 3 — the evidence and provenance view for one proximity finding.
//
// This is the thing Xenith is actually evaluating: not "did it fire" but "can
// we trust it". Everything here was written by the detector and is stored on
// the row; this panel only lays it out. Nothing is recomputed and nothing is
// re-judged — that boundary is the governance rule the whole project sits on
// (we supply evidence and our own uncertainty; TCE/CAATS decides what it
// means).
import { useEffect, useState } from "react";
import type { Detection } from "../api/types";
import { fetchJSON } from "../api/client";

const ENTITY_PREFIX = /^[a-z0-9_]+:/i;

// The versioned rule set, copied from configs/detectors/proximity.yaml so the
// panel can say "2.00 nm against a 3.00 nm limit" rather than just the
// measurement. Copying thresholds into the UI is a duplication, so it is
// pinned: every detection carries the config version that produced it, and if
// that stops matching CONFIG_VERSION the panel says so out loud instead of
// quietly showing limits the detector no longer uses.
const CONFIG_VERSION = "2026-11-03.1";
const TIER_LIMITS: Record<string, { horizontal_nm: number; vertical_ft: number }> = {
  HIGH: { horizontal_nm: 0.5, vertical_ft: 400 },
  MEDIUM: { horizontal_nm: 1.5, vertical_ft: 700 },
  LOW: { horizontal_nm: 3.0, vertical_ft: 900 },
};

interface Evidence {
  evidence_type?: string;
  summary?: string;
  entity_id?: string;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

interface TrackSummary {
  entityId: string;
  fixes: number;
  from: string | null;
  to: string | null;
}

function num(value: unknown, digits: number): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
}

function bareHex(id: string): string {
  return id.replace(ENTITY_PREFIX, "").toUpperCase();
}

function clockTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString();
}

// Confidence is certainty about the geometry, NOT how dangerous the encounter
// is — the most common misreading of this screen, so the panel says it in
// words as well as a number.
function uncertaintyPhrase(confidence: number | null): string {
  if (confidence === null) return "not reported";
  if (confidence >= 0.85) return "high certainty about the geometry";
  if (confidence >= 0.65) return "moderate certainty about the geometry";
  if (confidence >= 0.45) return "limited certainty — treat as indicative";
  return "low certainty — corroborate before acting";
}

function metaOf(row: Detection): Record<string, unknown> {
  const m = row.metadata;
  return m && typeof m === "object" ? (m as Record<string, unknown>) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function ProximityDetail({ row, onClose }: { row: Detection; onClose: () => void }) {
  const meta = metaOf(row);
  const evidence: Evidence[] = Array.isArray(row.evidence) ? (row.evidence as Evidence[]) : [];
  const cpa = evidence.find((e) => e.evidence_type === "predicted_closest_approach");
  const members = Array.isArray(row.member_entity_ids)
    ? row.member_entity_ids.filter((id): id is string => typeof id === "string")
    : [];

  const severity = String(row.severity).toUpperCase();
  const limits = TIER_LIMITS[severity];
  const staleConfig =
    typeof meta.baseline_or_model_version === "string" &&
    meta.baseline_or_model_version !== CONFIG_VERSION;

  const horizontal = typeof row.predicted_horizontal_nm === "number" ? row.predicted_horizontal_nm : null;
  const vertical = typeof row.predicted_vertical_ft === "number" ? row.predicted_vertical_ft : null;
  const confidence = typeof row.confidence === "number" ? row.confidence : null;

  // Provenance: how many fixes each aircraft actually contributed, and over
  // what span. The geometry itself is drawn on the case map; this is the
  // "where did the data come from" half of the same question.
  const [tracks, setTracks] = useState<TrackSummary[]>([]);
  useEffect(() => {
    let cancelled = false;
    Promise.all(
      members.map((id) =>
        fetchJSON<{ features: Array<{ properties: { points: Array<{ observed_at: string }> } }> }>(
          "/observations/tracks",
          { entity_id: id, lookback_hours: 24 },
        )
          .then((fc) => {
            const points = fc.features?.[0]?.properties?.points ?? [];
            return {
              entityId: id,
              fixes: points.length,
              from: points[0]?.observed_at ?? null,
              to: points[points.length - 1]?.observed_at ?? null,
            };
          })
          .catch(() => ({ entityId: id, fixes: 0, from: null, to: null })),
      ),
    ).then((summaries) => {
      if (!cancelled) setTracks(summaries);
    });
    return () => {
      cancelled = true;
    };
    // members is derived from row; row.detection_id identifies it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.detection_id]);

  return (
    <aside className="prox-detail" role="dialog" aria-label="Detection detail">
      <div className="prox-detail__head">
        <div>
          <h3>
            {members.length === 2
              ? `${bareHex(members[0])} ↔ ${bareHex(members[1])}`
              : bareHex(String(row.entity_id))}
          </h3>
          <p className="prox-detail__sub">
            {String(row.detection_type)} · {String(row.detector_id)} v{String(row.detector_version)}
          </p>
        </div>
        <button className="btn ghost" onClick={onClose} aria-label="Close detail">
          Close
        </button>
      </div>

      {typeof meta.demo_narrative === "string" && (
        <p className="prox-detail__narrative">{meta.demo_narrative}</p>
      )}

      <section>
        <h4>Why it fired</h4>
        {limits ? (
          <table className="prox-detail__measures">
            <thead>
              <tr>
                <th scope="col">Measured at closest approach</th>
                <th scope="col">{severity} limit</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{num(horizontal, 2)} nm horizontal</td>
                <td>&lt; {limits.horizontal_nm.toFixed(2)} nm</td>
              </tr>
              <tr>
                <td>{num(vertical, 0)} ft vertical</td>
                <td>&lt; {limits.vertical_ft} ft</td>
              </tr>
            </tbody>
          </table>
        ) : (
          <p className="prox-detail__muted">No tier limits recorded for severity {severity}.</p>
        )}
        <p className="prox-detail__muted">
          Both conditions must hold for a tier to fire. Limits from{" "}
          <code>configs/detectors/proximity.yaml</code>, rule set{" "}
          {String(meta.baseline_or_model_version ?? "—")}.
        </p>
        {staleConfig && (
          <p className="prox-detail__warn">
            This detection was produced by rule set {String(meta.baseline_or_model_version)}, but
            the limits shown above were copied from {CONFIG_VERSION}. They may no longer match.
          </p>
        )}
      </section>

      <section>
        <h4>What the detector observed</h4>
        <ul className="prox-detail__facts">
          {strings(meta.explanation_facts).map((fact) => (
            <li key={fact}>{fact}</li>
          ))}
        </ul>
      </section>

      <section>
        <h4>How sure we are</h4>
        <p>
          <strong>{num(confidence, 2)}</strong> — {uncertaintyPhrase(confidence)}.
        </p>
        <p className="prox-detail__muted">
          Confidence is certainty about the <em>prediction</em>, not how dangerous the encounter
          was. It falls as the forecast reaches further ahead and as the aircraft&apos;s own
          reported position accuracy worsens. Severity <strong>{severity}</strong> describes how
          close they were predicted to pass; anomaly score{" "}
          <strong>{num(meta.anomaly_score, 3)}</strong> is how far inside the loosest tier that
          sits. Whether any of it was dangerous depends on clearances we cannot see — a separate
          Xenith service makes that call.
        </p>
      </section>

      <section>
        <h4>Known limitations</h4>
        <ul className="prox-detail__facts">
          {strings(meta.limitations).map((limit) => (
            <li key={limit}>{limit}</li>
          ))}
        </ul>
      </section>

      <section>
        <h4>Provenance</h4>
        <dl className="prox-detail__kv">
          <dt>Evaluated</dt>
          <dd>{clockTime(cpa?.timestamp ?? row.temporal_bounds_start)}</dd>
          <dt>Alert window</dt>
          <dd>
            {clockTime(row.temporal_bounds_start)} → {clockTime(row.temporal_bounds_end)}
          </dd>
          <dt>Feature schema</dt>
          <dd>{String(meta.feature_schema_version ?? "—")}</dd>
          <dt>Detection id</dt>
          <dd className="prox-detail__mono">{String(row.detection_id)}</dd>
        </dl>
        {tracks.map((track) => (
          <p key={track.entityId} className="prox-detail__muted">
            {bareHex(track.entityId)} — {track.fixes} position report
            {track.fixes === 1 ? "" : "s"}
            {track.fixes > 0 && ` between ${clockTime(track.from)} and ${clockTime(track.to)}`}
          </p>
        ))}
      </section>
    </aside>
  );
}
