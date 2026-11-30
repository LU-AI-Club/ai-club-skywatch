// A small drawing of one incursion for the detail panel: the zone's outline,
// the aircraft's recent track, and in red the stretch the detector counted as
// inside (Week 15, Item 3: "the aircraft's recent track").
//
// An SVG rather than a second Leaflet map: it has to fit a 360 px side panel,
// work in both the 2D and 3D views, and load instantly. The big map beside it
// is for exploring; this sketch answers "where was it, and which part counted".
import { useMemo } from "react";
import { useAircraftTrack } from "../caseMap/hooks";
import { inZoneStretch } from "./evidence";
import { zoneColor, type ZoneFeature } from "./zones";

const W = 320;
const H = 190;
const PAD = 12;
const QUIET = "#64748b";
const ALERT = "#ef4444";

type LatLng = [number, number];

function rings(zone: ZoneFeature | undefined): LatLng[][] {
  const g = zone?.geometry;
  if (!g) return [];
  const toLatLng = (ring: number[][]) => ring.map(([lon, lat]) => [lat, lon] as LatLng);
  if (g.type === "Polygon") return [toLatLng(g.coordinates[0] as number[][])];
  if (g.type === "MultiPolygon") {
    return (g.coordinates as number[][][][]).map((poly) => toLatLng(poly[0]));
  }
  return [];
}

export function TrackSketch({
  entityId,
  zone,
  start,
  end,
}: {
  entityId: string;
  zone: ZoneFeature | undefined;
  start: string | null;
  end: string | null;
}) {
  const track = useAircraftTrack(entityId);

  const drawing = useMemo(() => {
    const zoneRings = rings(zone);
    const latlngs = track?.latlngs ?? [];
    const stretch = inZoneStretch(track?.points ?? [], latlngs, start, end);

    // Frame the zone and the stretch, not the whole track: a 24-hour track
    // would shrink the part that matters to a few pixels.
    const framed = [...zoneRings.flat(), ...stretch];
    if (!framed.length) return null;
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const [lat, lon] of framed) {
      minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
      minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
    }
    // Longitude degrees shrink with latitude; scale so the shape is not stretched.
    const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
    const spanX = Math.max((maxLon - minLon) * k, 1e-4) * 1.25;
    const spanY = Math.max(maxLat - minLat, 1e-4) * 1.25;
    const scale = Math.min((W - 2 * PAD) / spanX, (H - 2 * PAD) / spanY);
    const cx = (minLon + maxLon) / 2;
    const cy = (minLat + maxLat) / 2;
    const xy = ([lat, lon]: LatLng) =>
      `${(W / 2 + (lon - cx) * k * scale).toFixed(1)},${(H / 2 - (lat - cy) * scale).toFixed(1)}`;
    const path = (pts: LatLng[]) => pts.map(xy).join(" ");
    return {
      zones: zoneRings.map(path),
      track: latlngs.length > 1 ? path(latlngs) : null,
      stretch: stretch.length > 1 ? path(stretch) : null,
      entry: stretch.length ? xy(stretch[0]).split(",").map(Number) : null,
      exit: stretch.length ? xy(stretch[stretch.length - 1]).split(",").map(Number) : null,
    };
  }, [track, zone, start, end]);

  if (!track) return <p className="nfz-muted">Loading track…</p>;
  if (!drawing || !drawing.stretch) {
    return (
      <p className="nfz-muted">
        No track reports in the stored time range for this aircraft, so there is nothing to draw.
      </p>
    );
  }

  const color = zoneColor(zone?.properties.zone_type);
  return (
    <figure className="nfz-sketch">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Track through the zone">
        {drawing.zones.map((pts, i) => (
          <polygon key={i} points={pts} fill={color} fillOpacity={0.14} stroke={color} strokeWidth={1.2} />
        ))}
        {drawing.track && (
          <polyline points={drawing.track} fill="none" stroke={QUIET} strokeWidth={1.5} strokeOpacity={0.8} />
        )}
        <polyline points={drawing.stretch} fill="none" stroke={ALERT} strokeWidth={3} strokeLinejoin="round" />
        {drawing.entry && <circle cx={drawing.entry[0]} cy={drawing.entry[1]} r={3.5} fill={ALERT} />}
        {drawing.exit && (
          <circle cx={drawing.exit[0]} cy={drawing.exit[1]} r={3.5} fill="none" stroke={ALERT} strokeWidth={1.5} />
        )}
      </svg>
      <figcaption className="nfz-muted">
        <span style={{ color: ALERT }}>━</span> counted as inside · <span style={{ color: QUIET }}>━</span> rest of
        track · ● entry ○ exit
      </figcaption>
    </figure>
  );
}
