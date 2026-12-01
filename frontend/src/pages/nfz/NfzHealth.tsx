// "Is the detector alive, or is the sky just quiet?" for the NFZ page.
//
// An empty incursion table looks the same whether the detector is working and
// found nothing or has stopped. The run heartbeat in detector_runs tells them
// apart: every run writes a row whether or not it found anything.
//
// The shared components/DetectorHealth.tsx is fixed to the proximity detector,
// so NFZ has its own line here. It also says when the latest run was the demo
// loader rather than the live runner, so nobody mistakes a one-off load for a
// live feed.
import { useEffect, useState } from "react";
import { useDetectorRuns } from "../../api/hooks";

const DETECTOR_ID = "skywatch.no_fly_zone";
// The live runner ticks every few seconds; five quiet minutes means it is not running.
const STALE_AFTER_MS = 5 * 60_000;
const REFRESH_MS = 30_000;

function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

export function NfzHealth() {
  const { data, error, reload } = useDetectorRuns({ detector_id: DETECTOR_ID, limit: 5 });
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 5_000);
    const refetch = window.setInterval(reload, REFRESH_MS);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(refetch);
    };
  }, [reload]);

  if (error && !data) return <div className="nfz-health bad">Detector status unavailable: {error}</div>;
  if (!data) return <div className="nfz-health">Checking detector status…</div>;

  // A RUNNING row has no counts yet; showing it would flash "found 0".
  const latest = data
    .filter((r) => r.detector_id === DETECTOR_ID && r.status !== "RUNNING")
    .sort(
      (a, b) =>
        Date.parse(b.completed_at ?? b.started_at) - Date.parse(a.completed_at ?? a.started_at),
    )[0];

  if (!latest) return <div className="nfz-health bad">No-fly-zone detector: no runs recorded yet</div>;

  const at = Date.parse(latest.completed_at ?? latest.started_at);
  const failed = latest.status === "FAILED";
  const stale = !Number.isFinite(at) || now - at > STALE_AFTER_MS;
  const counts = latest.counts ?? {};
  const num = (k: string) => (Number.isFinite(Number(counts[k])) ? Number(counts[k]) : null);
  const reports = num("observations");
  const found = num("detections");
  const demo = counts.source === "demo loader";

  return (
    <div className={`nfz-health ${failed ? "bad" : stale ? "stale" : ""}`} role="status">
      <span>
        {demo ? "Demo loader" : "Detector"} last ran {Number.isFinite(at) ? ago(now - at) : "—"}
      </span>
      <b>{failed ? "FAILED" : stale && !demo ? "STALE" : latest.status}</b>
      {reports !== null && <span>{reports.toLocaleString()} reports checked</span>}
      {found !== null && <span>{found.toLocaleString()} incursions found</span>}
      {demo && stale && <span>live runner not reporting: showing loaded demo scenarios</span>}
      {failed && latest.error && <span>{latest.error}</span>}
    </div>
  );
}
