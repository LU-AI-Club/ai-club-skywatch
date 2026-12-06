import { Link } from "react-router-dom";
import { useObservations } from "../api/observations";

const GITHUB_URL = "https://github.com/LU-AI-Club/ai-club-skywatch";
const LINKEDIN_URL = "linkedin.com/company/luaiclub/";

// Landing page: what the project is, a way into the detections console, and
// where to find the club.
export function Landing() {
  const { aircraft, lastUpdated } = useObservations();
  return (
    <div className="page">
      <div className="page-head">
        <h1>AI Club SkyWatch</h1>
        <p className="owner">
          Live airspace monitoring over Lynchburg, built by the club. Three teams,
          three detectors, one map.
        </p>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <p style={{ marginTop: 0, color: "var(--muted)" }}>
          <strong style={{ color: "var(--text)" }}>SkyWatch</strong> is the Liberty
          University AI Club's Fall 2026 project — the air-domain extension of
          Xenith's <strong style={{ color: "var(--text)" }}>SENTINEL</strong>{" "}
          threat-detection platform. Three student teams each built one detector
          that watches live ADS-B aircraft data over Lynchburg (KLYH):{" "}
          <strong style={{ color: "var(--text)" }}>spoofing</strong> (physically
          implausible or contradictory reports),{" "}
          <strong style={{ color: "var(--text)" }}>proximity</strong> (aircraft
          predicted onto a dangerously close approach), and a{" "}
          <strong style={{ color: "var(--text)" }}>no-fly zone</strong> detector
          (incursions into restricted airspace).
        </p>
        <p style={{ marginBottom: 0, color: "var(--muted)" }}>
          A live ADS-B feed lands in a database, the three detectors run against it
          continuously, and each emits a standard SENTINEL detection that this app
          reads through a read-only API.{"  "}
          <strong style={{ color: "var(--text)" }}>
            {aircraft.length} aircraft
          </strong>{" "}
          are being tracked right now
          {lastUpdated ? ` (updated ${lastUpdated.toLocaleTimeString()}).` : "."}
        </p>
        <p style={{ marginBottom: 0, marginTop: 16 }}>
          <Link to="/cases" className="btn">
            Browse all detections →
          </Link>
        </p>
      </div>

      <div className="stat-grid">
        <Link to="/cases" className="card" style={{ borderColor: "var(--accent)" }}>
          <div className="value" style={{ fontSize: 18 }}>Detections →</div>
          <div className="label" style={{ color: "var(--muted)" }}>
            Every finding from all three detectors, with its case detail.
          </div>
        </Link>
        <Link to="/map" className="card">
          <div className="value" style={{ fontSize: 18 }}>Live map →</div>
          <div className="label" style={{ color: "var(--muted)" }}>
            Every aircraft, with detector overlays.
          </div>
        </Link>
        <Link to="/spoofing" className="card">
          <div className="value" style={{ fontSize: 18 }}>Spoofing →</div>
          <div className="label" style={{ color: "var(--muted)" }}>
            Identity and physics anomalies.
          </div>
        </Link>
        <Link to="/proximity" className="card">
          <div className="value" style={{ fontSize: 18 }}>Proximity →</div>
          <div className="label" style={{ color: "var(--muted)" }}>
            Aircraft on a close approach.
          </div>
        </Link>
        <Link to="/no-fly-zone" className="card">
          <div className="value" style={{ fontSize: 18 }}>No-fly zone →</div>
          <div className="label" style={{ color: "var(--muted)" }}>
            Incursions into restricted airspace.
          </div>
        </Link>
      </div>

      <footer
        style={{
          marginTop: 28,
          paddingTop: 16,
          borderTop: "1px solid var(--border)",
          display: "flex",
          gap: 18,
          flexWrap: "wrap",
          alignItems: "center",
          color: "var(--muted)",
          fontSize: 14,
        }}
      >
        <span>Liberty University AI Club · Fall 2026</span>
        <span style={{ marginLeft: "auto", display: "flex", gap: 18 }}>
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
            GitHub
          </a>
          <a href={LINKEDIN_URL} target="_blank" rel="noopener noreferrer">
            LinkedIn
          </a>
        </span>
      </footer>
    </div>
  );
}
