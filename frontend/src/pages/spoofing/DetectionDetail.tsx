// Deliverable 2b — one finding in full.
//
// The table row is a summary. This is where the detector's reasoning actually
// becomes visible, and it is the part of the page that could not be built by
// any other team: our table has no detector-specific columns, so everything
// that explains a finding lives inside `metadata` and `evidence`.
//
// The rule here is display, never re-judge. The detector already decided this
// fired, already measured the value against its threshold, and already wrote
// the explanation in plain English. A page that recomputed any of that could
// disagree with the detector, and then there would be two answers.
import type { Detection } from "../../api/types";
import { SPOOFING_GATES } from "./AlgorithmPanel";
import { TrackSketch } from "./TrackSketch";

const NAMES = new Map(SPOOFING_GATES.map((g) => [g.gate, g.name]));
const QUESTIONS = new Map(SPOOFING_GATES.map((g) => [g.gate, g.question]));

function meta(d: Detection): Record<string, unknown> {
  const m = d.metadata;
  return m && typeof m === "object" ? (m as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function list(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? String(iso) : t.toLocaleString();
}


/**
 * Confidence in words as well as a number.
 *
 * Week 15 asks for "a number *and* an uncertainty phrasing", and the reason is
 * that 0.73 means nothing to someone seeing it for the first time. The bands
 * describe how sure the detector is that two things disagree -- never how
 * dangerous it is, which is not a question this detector answers.
 */
function uncertainty(confidence: number | null): string | null {
  if (confidence === null) return null;
  if (confidence >= 0.9) return "near certain the readings disagree";
  if (confidence >= 0.7) return "confident the readings disagree";
  if (confidence >= 0.5) return "a likely disagreement, worth a look";
  return "weak evidence — could be measurement error";
}

interface Step {
  step_name?: unknown;
  timestamp?: unknown;
  parameters?: unknown;
}

function provenanceOf(d: Detection): {
  system: string | null;
  sourceRef: string | null;
  chain: Step[];
} {
  const p = d.provenance;
  if (!p || typeof p !== "object") return { system: null, sourceRef: null, chain: [] };
  const rec = p as Record<string, unknown>;
  const chain = Array.isArray(rec.processing_chain) ? (rec.processing_chain as Step[]) : [];
  return {
    system: typeof rec.source_system === "string" ? rec.source_system : null,
    sourceRef: typeof rec.raw_source_ref === "string" ? rec.raw_source_ref : null,
    chain,
  };
}

export function DetectionDetail({
  detection,
  onClose,
}: {
  detection: Detection | null;
  onClose: () => void;
}) {
  if (!detection) return null;

  const m = meta(detection);
  const gate = str(m.gate);
  const event = (m.event && typeof m.event === "object" ? m.event : {}) as Record<string, unknown>;

  const measured = num(event.measured);
  const threshold = num(event.threshold);
  const unit = str(event.unit) ?? "";
  const score = num(m.anomaly_score);
  const facts = list(m.explanation_facts);
  const provenance = provenanceOf(detection);
  const phrase = uncertainty(
    typeof detection.confidence === "number" ? detection.confidence : null,
  );
  const limits = list(m.limitations);

  // How far past the line it went. The detector's own severity already
  // reflects this, but the ratio is what makes "barely" visible: a finding
  // 0.02% over its threshold and one at triple it are both "fired".
  const over =
    measured !== null && threshold !== null && threshold !== 0
      ? ((measured - threshold) / Math.abs(threshold)) * 100
      : null;

  return (
    <aside className="detail" role="dialog" aria-label="Detection detail">
      <header className="detail-head">
        <div>
          <h2>{gate ? (NAMES.get(gate) ?? gate) : detection.detection_type}</h2>
          <code className="detail-id">{detection.entity_id}</code>
        </div>
        <button className="btn ghost" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </header>

      {gate && QUESTIONS.has(gate) && (
        <p className="detail-what">{QUESTIONS.get(gate)}</p>
      )}

      {/* The measurement, in the detector's own units. */}
      {measured !== null && threshold !== null && (
        <div className="detail-measure">
          <div>
            <span className="muted">measured</span>
            <strong>
              {measured.toFixed(2)} {unit}
            </strong>
          </div>
          <div>
            <span className="muted">limit</span>
            <strong>
              {threshold.toFixed(2)} {unit}
            </strong>
          </div>
          {over !== null && (
            <div>
              <span className="muted">over by</span>
              <strong className={over < 1 ? "thin" : undefined}>
                {over < 1 ? over.toFixed(2) : over.toFixed(0)}%
              </strong>
            </div>
          )}
        </div>
      )}

      {over !== null && over < 1 && (
        <p className="detail-caveat">
          This one only just crossed its threshold. Treat it as weak evidence —
          a slightly different reading would not have fired it.
        </p>
      )}

      {/* Written by the detector at the moment it fired. Shown verbatim. */}
      {facts.length > 0 && (
        <>
          <h3>What was observed</h3>
          <ul className="detail-facts">
            {facts.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </>
      )}

      {/* The detector states what it cannot tell you. Hiding this would make
          the finding look more certain than it is. */}
      {limits.length > 0 && (
        <>
          <h3>What this does not tell you</h3>
          <ul className="detail-limits">
            {limits.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </>
      )}

      <h3>Details</h3>
      <dl className="detail-grid">
        <dt>Severity</dt>
        <dd>{detection.severity}</dd>
        <dt>Confidence</dt>
        <dd>
          {typeof detection.confidence === "number" ? detection.confidence.toFixed(2) : "—"}
          {score !== null && <span className="muted"> (anomaly {score.toFixed(2)})</span>}
          {phrase && <div className="muted small">{phrase}</div>}
        </dd>
        <dt>First seen</dt>
        <dd>{when(detection.temporal_bounds_start)}</dd>
        <dt>Last seen</dt>
        <dd>{when(detection.last_detected_at)}</dd>
        <dt>Position</dt>
        <dd>
          {typeof detection.latitude === "number" && typeof detection.longitude === "number"
            ? `${detection.latitude.toFixed(4)}, ${detection.longitude.toFixed(4)}`
            : "not on the map — this rule is about identity, not place"}
        </dd>
        <dt>Rule</dt>
        <dd>
          <code>{gate ?? "—"}</code>
          {/* The version matters for an audit: thresholds change, and a
              finding from 0.1.0 was judged by 0.1.0's limits. */}
          <span className="muted"> · {detection.detector_version}</span>
        </dd>
      </dl>

      {/* Item 3: the recent track, so the finding sits in context rather than
          being a number on its own. */}
      <h3>Recent track</h3>
      <TrackSketch
        entityId={String(detection.entity_id)}
        flaggedFrom={detection.temporal_bounds_start ?? null}
        flaggedTo={detection.temporal_bounds_end ?? null}
      />

      {/* Item 3: where this came from and what processed it. The TCE question
          is "can we trust it", and lineage is half the answer -- the other
          half is the measurement above. */}
      <h3>Where this came from</h3>
      <dl className="detail-grid">
        <dt>Source</dt>
        <dd>{provenance.system ?? "—"}</dd>
        <dt>Record</dt>
        <dd>
          <code className="wrap">{provenance.sourceRef ?? "—"}</code>
        </dd>
        <dt>Detector</dt>
        <dd>
          {detection.detector_id} <span className="muted">{detection.detector_version}</span>
        </dd>
      </dl>

      {provenance.chain.length > 0 && (
        <ol className="lineage">
          {provenance.chain.map((step, i) => {
            const name = typeof step.step_name === "string" ? step.step_name : `step ${i + 1}`;
            const params =
              step.parameters && typeof step.parameters === "object"
                ? (step.parameters as Record<string, unknown>)
                : null;
            return (
              <li key={i}>
                <code>{name}</code>
                {typeof step.timestamp === "string" && (
                  <span className="muted"> · {when(step.timestamp)}</span>
                )}
                {params && (
                  // The thresholds this finding was judged against, recorded
                  // at the moment it fired. Collapsed because it is long, and
                  // present because "what limit did you use?" is the first
                  // question anyone audits.
                  <details className="params">
                    <summary className="muted small">
                      {Object.keys(params).length} settings in force
                    </summary>
                    <dl className="param-grid">
                      {Object.entries(params).map(([k, v]) => (
                        <div key={k}>
                          <dt>{k}</dt>
                          <dd>{String(v)}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </aside>
  );
}
