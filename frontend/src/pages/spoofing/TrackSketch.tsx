// The aircraft's recent path, drawn inline in the detail panel.
//
// Week 15 Item 3 asks for the track alongside the evidence. A full Leaflet map
// in a side panel is heavy and duplicates the case map, so this is a plain SVG
// sketch of the shape: no basemap, no interaction, just the path with the
// flagged stretch in red and a dot for where the aircraft ended up.
//
// The shape is the point. A teleport is a straight line shooting off the side
// of an otherwise normal track, and that reads instantly at this size — you do
// not need coastlines to see it.
import { useEffect, useState } from "react";
import { fetchJSON } from "../../api/client";

interface TrackPoint {
  observed_at: string;
  latitude: number;
  longitude: number;
}

interface TrackResponse {
  features?: Array<{
    geometry?: { coordinates?: [number, number][] };
    properties?: { points?: TrackPoint[] };
  }>;
}

const W = 260;
const H = 110;
const PAD = 10;

function msOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

export function TrackSketch({
  entityId,
  flaggedFrom,
  flaggedTo,
}: {
  entityId: string;
  flaggedFrom: string | null;
  flaggedTo: string | null;
}) {
  const [points, setPoints] = useState<TrackPoint[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const hex = entityId.includes(":") ? entityId.split(":").pop()! : entityId;
    let cancelled = false;
    setPoints(null);
    setFailed(false);
    fetchJSON<TrackResponse>("/observations/tracks", { entity_id: hex, lookback_hours: 24 })
      .then((fc) => {
        if (cancelled) return;
        setPoints(fc.features?.[0]?.properties?.points ?? []);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [entityId]);

  if (failed) return <p className="muted small">Track unavailable.</p>;
  if (points === null) return <p className="muted small">Loading track…</p>;
  if (points.length < 2) {
    return <p className="muted small">No track recorded for this aircraft in the last 24 h.</p>;
  }

  // Equirectangular, scaled to fit. Longitude is squeezed by cos(latitude) so
  // the shape is not stretched sideways — a 90-degree turn should look like a
  // 90-degree turn.
  const lats = points.map((p) => p.latitude);
  const lons = points.map((p) => p.longitude);
  const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const kx = Math.cos((midLat * Math.PI) / 180);

  const xs = lons.map((lon) => lon * kx);
  const ys = lats;
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  // A track that barely moves would otherwise divide by ~zero and explode.
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  const scale = Math.min((W - PAD * 2) / spanX, (H - PAD * 2) / spanY);

  const project = (i: number): [number, number] => [
    PAD + (xs[i] - minX) * scale + (W - PAD * 2 - spanX * scale) / 2,
    // SVG y grows downward; latitude grows north, so flip it.
    H - PAD - (ys[i] - minY) * scale - (H - PAD * 2 - spanY * scale) / 2,
  ];

  const all = points.map((_, i) => project(i));
  const fromMs = msOf(flaggedFrom);
  const toMs = msOf(flaggedTo) ?? fromMs;

  // Same rule as the case overlay: the detector's own bounds decide what is
  // red, with one fix of overlap so a two-fix jump draws as a line.
  const insideIdx = points
    .map((p, i) => ({ t: msOf(p.observed_at), i }))
    .filter(({ t }) => t !== null && fromMs !== null && t >= fromMs && t <= (toMs ?? fromMs))
    .map(({ i }) => i);

  const flagged =
    insideIdx.length > 0
      ? all.slice(Math.max(0, insideIdx[0] - 1), Math.min(all.length, insideIdx[insideIdx.length - 1] + 2))
      : [];

  const path = (pts: [number, number][]) =>
    pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

  const [lastX, lastY] = all[all.length - 1];

  return (
    <figure className="sketch">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        height={H}
        role="img"
        aria-label={`Recent track for ${entityId}, ${points.length} fixes`}
      >
        <path d={path(all)} fill="none" stroke="var(--muted)" strokeWidth={1.5} opacity={0.65} />
        {flagged.length > 1 && (
          <path d={path(flagged)} fill="none" stroke="var(--sev-critical)" strokeWidth={2.5} />
        )}
        <circle cx={lastX} cy={lastY} r={3} fill="none" stroke="var(--muted)" strokeWidth={1.5} />
      </svg>
      <figcaption className="muted small">
        {points.length} fixes over the last 24 h
        {flagged.length > 1 && <> · the flagged stretch is in red</>}
      </figcaption>
    </figure>
  );
}
