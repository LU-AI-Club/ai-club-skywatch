"""Load the curated no-fly-zone demo scenarios into the database.

Week 15, Items 1 and 2. One command that reads the scenario set in
``air/detectors/no_fly_zone/fixtures/demo/SCENARIOS.json``, **rebases each
track's timestamps to now**, writes the tracks to ``observations``, runs the
no-fly-zone detector over them, and upserts what it finds into
``no_fly_zone_detections``. After that, ``/cases``, ``/map`` and the No-fly
zone page all show recent detections that the detector really produced.

Run it::

    python scripts/add_no_fly_zone_detections.py --list            # what is in the set
    python scripts/add_no_fly_zone_detections.py --list --verify   # ...and check each one
    python scripts/add_no_fly_zone_detections.py                   # load everything
    python scripts/add_no_fly_zone_detections.py --only p56-white-house
    python scripts/add_no_fly_zone_detections.py --truncate        # clear ours and stop

Why the rebasing matters
------------------------
Every API endpoint filters on ``now() - lookback``. The tracks carry
timestamps from when they were recorded or scripted, so loaded as-is they fall
outside the page's window and the demo shows an empty map.

Each scenario is shifted by **one constant offset** so its last report lands
near ``now()``. One offset per scenario, not per row, so the spacing between
reports stays the same. That spacing is what decides how long an aircraft was
inside a zone and whether a fast aircraft is caught between two reports.

The detector runs on the rebased timestamps, the same way the live runner
would. So zone schedules are judged against the time you load: P-56 and
DEMO-1 are always active, R-6602A is only HIGH in its May-September season,
and MOAs are LOW at any hour. ``--list --verify --at <time>`` rehearses a
specific demo time.

Zones
-----
The live runner's set: the real FAA zones in ``klyh-local-faa.geojson`` plus
the synthetic ``DEMO-1`` from ``klyh-demo.geojson``. These are the same two
files the frontend draws (``frontend/public/airspace/``), so every detection's
``zone_id`` matches a polygon on the page.

What it will not do
-------------------
It never changes a detection. The detector decides; this script moves data
and records what came out. It also never writes to another team's table:
``TABLE`` is a constant, not an argument.

Safe to re-run. Each run first removes what earlier runs of this script wrote
(observations with ``source_id = 'demo-nfz'``, detections tagged
``demo_scenario``), so the end state is the same however many times you run it.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import logging
import math
import sys
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

# Narratives are read aloud off this output and contain dashes and quotes;
# Windows consoles default to cp1252. Same fix as add_spoofing_detections.py.
if hasattr(sys.stdout, "reconfigure"):
    with contextlib.suppress(ValueError, OSError):  # a redirected or closed stream
        sys.stdout.reconfigure(encoding="utf-8")

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from air.detectors.no_fly_zone import build_live_detector  # noqa: E402
from air.detectors.no_fly_zone.live import TABLE, extra_columns  # noqa: E402
from air.live.persistence import dedup_key, finish_run, persist, start_run  # noqa: E402
from air.models.observation import AdsbObservation  # noqa: E402
from air.normalizers.adsb_csv import iter_observations  # noqa: E402

DEMO_DIR = REPO_ROOT / "air" / "detectors" / "no_fly_zone" / "fixtures" / "demo"
MANIFEST = DEMO_DIR / "SCENARIOS.json"

DETECTOR_ID = "skywatch.no_fly_zone"
DOMAIN = "air"
DEFAULT_DSN = "postgresql://skywatch:skywatch@localhost:5432/skywatch"

# Our own source_id, NOT the spoofing loader's "demo": that script deletes every
# observation with source_id = 'demo' on each run, which would take our tracks
# (and the case-map pictures built from them) with it.
SOURCE_ID = "demo-nfz"

H3_RES7, H3_RES9 = 7, 9
EARTH_R_M = 6_371_000.0
M_PER_NM = 1852.0

# A scripted track starts here before rebasing. Any fixed time works, because
# rebasing moves it; fixing it keeps the generated source_row_ids stable.
SCRIPT_EPOCH = datetime(2026, 11, 17, 15, 0, tzinfo=UTC)


# --- the manifest ------------------------------------------------------------
def load_manifest() -> list[dict[str, Any]]:
    data = json.loads(MANIFEST.read_text(encoding="utf-8"))
    return data["scenarios"]


# --- building each scenario's track ------------------------------------------
def _offset(lat0: float, lon0: float, north_m: float, east_m: float) -> tuple[float, float]:
    lat = lat0 + math.degrees(north_m / EARTH_R_M)
    lon = lon0 + math.degrees(east_m / (EARTH_R_M * math.cos(math.radians(lat0))))
    return lat, lon


def _obs(
    spec: dict[str, Any], t: float, lat: float, lon: float, track_deg: float | None
) -> AdsbObservation:
    alt = spec.get("alt_ft")
    return AdsbObservation(
        icao24=spec["icao24"],
        observed_at=SCRIPT_EPOCH + timedelta(seconds=t),
        latitude=lat,
        longitude=lon,
        altitude_ft=alt,
        alt_geom_ft=alt,
        ground_speed_kt=spec.get("speed_kt"),
        track_deg=track_deg,
        nic=8,
        nacp=9,
        squawk=spec.get("squawk"),
        callsign=spec.get("callsign"),
        on_ground=False,
        source_row_id=f"scripted:{spec['icao24']}:{t:.0f}",
    )


def crossing(spec: dict[str, Any]) -> list[AdsbObservation]:
    """A straight, level track through ``through``, starting and ending 6 nm out.

    Same geometry as ``crossing()`` in test_nfz_recall.py, so a scenario here
    and a recall test there describe the same flight.
    """
    lat0, lon0 = spec["through"]
    speed_ms = spec["speed_kt"] * M_PER_NM / 3600.0
    heading = math.radians(spec["heading_deg"])
    half_m = spec.get("half_length_nm", 6.0) * M_PER_NM
    step = float(spec.get("step_s", 1.0))
    out: list[AdsbObservation] = []
    t = 0.0
    while t <= 2 * half_m / speed_ms:
        along = -half_m + speed_ms * t
        lat, lon = _offset(lat0, lon0, along * math.cos(heading), along * math.sin(heading))
        out.append(_obs(spec, t, lat, lon, spec["heading_deg"]))
        t += step
    return out


def orbit(spec: dict[str, Any]) -> list[AdsbObservation]:
    """A slow circle around ``center``, as in the recall test's loiter case."""
    lat0, lon0 = spec["center"]
    dlat, dlon = spec["radius_deg"]
    step = float(spec.get("step_s", 1.0))
    out: list[AdsbObservation] = []
    t = 0.0
    while t < spec["duration_s"]:
        a = math.radians(2 * t)
        heading = (math.degrees(a) + 90.0) % 360.0
        out.append(_obs(spec, t, lat0 + dlat * math.cos(a), lon0 + dlon * math.sin(a), heading))
        t += step
    return out


def readsb_csv(spec: dict[str, Any]) -> list[AdsbObservation]:
    """Real reports for one aircraft, through the shared normalizer."""
    path = DEMO_DIR / spec["fixture"]
    rows = [o for o in iter_observations(str(path)) if o.icao24 == spec["icao24"]]
    return sorted(rows, key=lambda o: o.observed_at)


TRACK_KINDS = {"crossing": crossing, "orbit": orbit, "readsb_csv": readsb_csv}


def observations_of(scenario: dict[str, Any]) -> list[AdsbObservation]:
    spec = scenario["track"]
    try:
        build = TRACK_KINDS[spec["kind"]]
    except KeyError:
        raise ValueError(f"{scenario['name']}: unknown track kind {spec['kind']!r}") from None
    return build(spec)


# --- rebasing ----------------------------------------------------------------
def rebase(observations: list[AdsbObservation], *, end: datetime) -> list[AdsbObservation]:
    """Shift every observation by one offset so the last one lands at ``end``."""
    if not observations:
        return []
    delta = end - max(o.observed_at for o in observations)
    return [replace(o, observed_at=o.observed_at + delta) for o in observations]


def end_times(count: int, *, newest: datetime, spacing_minutes: float) -> list[datetime]:
    """Each scenario's end time, in manifest order, with the first newest.

    Staggered rather than all at ``newest``: a list where every row shares one
    timestamp looks like a glitch, and /cases orders newest-first. Manifest
    order is demo order, so the first scenario is the one on top of the list.
    """
    return [newest - timedelta(minutes=spacing_minutes * i) for i in range(count)]


# --- running the detector ----------------------------------------------------
def quiet_demo_zone_warning() -> None:
    """build_live_detector logs a WARNING about DEMO-1 every time it is built.

    That warning is right for the live runner, where demo zones are opt-in. Here
    they are the point, and we build one detector per scenario, so the same
    warning nine times buries the output. We print one note ourselves instead.
    """
    logging.getLogger("air.detectors.no_fly_zone").setLevel(logging.ERROR)


def detect(observations: list[AdsbObservation]) -> list[Any]:
    """Run one scenario through a fresh detector, the way the live runner does.

    Fresh per scenario so one scenario's open episodes cannot leak into the
    next. The live builder emits each incursion while it is open and again when
    it closes; both carry the same dedup_key (its start time does not move), so
    keep the last version of each, which is the closed one after ``flush()``.
    """
    detector = build_live_detector(demo_zones=True)
    found = detector.detect_observations(observations) + detector.flush()
    latest: dict[str, Any] = {}
    for d in found:
        latest[dedup_key(d)] = d
    return list(latest.values())


def zone_of(detection: Any) -> str:
    return str(detection.metadata["extras"]["zone_id"])


def outcome(detections: list[Any]) -> list[tuple[str, str]]:
    return sorted((zone_of(d), d.severity.name) for d in detections)


def expected(scenario: dict[str, Any]) -> list[tuple[str, str]]:
    """What the scenario must produce, whatever the time of day."""
    return sorted((e["zone_id"], e["severity"]) for e in scenario["expect"])


def optional(scenario: dict[str, Any]) -> set[tuple[str, str]]:
    """What it may also produce, depending on when it runs (``also_fires``).

    Zone schedules are judged at load time, so a zone that is only open in
    daylight fires at a 2 pm load and not at a 7 pm one. Listing it here keeps
    --verify honest at both times without pretending it is always there.
    """
    return {(e["zone_id"], e["severity"]) for e in scenario.get("also_fires", [])}


def matches(scenario: dict[str, Any], got: list[tuple[str, str]]) -> bool:
    """Everything required is there, and nothing outside required + optional."""
    want = expected(scenario)
    extra = [pair for pair in got if pair not in want]
    return all(pair in got for pair in want) and all(pair in optional(scenario) for pair in extra)


# --- writing observations ----------------------------------------------------
INSERT_OBSERVATION = """
INSERT INTO observations (
    observed_at, entity_id, domain, source_id,
    location, h3_index_res7, h3_index_res9,
    sog, cog, heading, nav_status,
    payload, provenance_id, raw_record_ref
) VALUES (
    %(observed_at)s, %(entity_id)s, %(domain)s, %(source_id)s,
    ST_SetSRID(ST_MakePoint(%(longitude)s, %(latitude)s), 4326)::geography,
    %(h3_res7)s, %(h3_res9)s,
    %(sog)s, %(cog)s, NULL, NULL,
    %(payload)s, %(provenance_id)s, %(raw_record_ref)s
)
ON CONFLICT (source_id, raw_record_ref, observed_at) WHERE raw_record_ref IS NOT NULL
DO NOTHING
"""


def observation_row(obs: AdsbObservation, scenario: str) -> dict[str, Any]:
    """One ``observations`` row; the same flat payload as load_observations_csv.py."""
    import h3
    from psycopg.types.json import Jsonb

    payload = {
        "hex": obs.icao24,
        "altitude_ft": obs.altitude_ft,
        "alt_geom_ft": obs.alt_geom_ft,
        "ground_speed_kt": obs.ground_speed_kt,
        "track_deg": obs.track_deg,
        "vertical_rate_fpm": obs.vertical_rate_fpm,
        "nic": obs.nic,
        "nacp": obs.nacp,
        "squawk": obs.squawk,
        "callsign": obs.callsign,
        "emitter_category": obs.emitter_category,
        "on_ground": obs.on_ground,
        "receiver_id": obs.receiver_id,
    }
    return {
        "observed_at": obs.observed_at,
        "entity_id": f"icao24:{obs.icao24}",
        "domain": DOMAIN,
        "source_id": SOURCE_ID,
        "latitude": obs.latitude,
        "longitude": obs.longitude,
        "h3_res7": h3.str_to_int(h3.latlng_to_cell(obs.latitude, obs.longitude, H3_RES7)),
        "h3_res9": h3.str_to_int(h3.latlng_to_cell(obs.latitude, obs.longitude, H3_RES9)),
        "sog": obs.ground_speed_kt,
        "cog": obs.track_deg,
        "payload": Jsonb(payload),
        "provenance_id": str(uuid4()),
        # Scenario-qualified so a human reading the table can tell which
        # scenario a row came from.
        "raw_record_ref": f"{SOURCE_ID}:{scenario}:{obs.icao24}@{obs.observed_at.isoformat()}",
    }


def write_observations(conn: Any, observations: list[AdsbObservation], scenario: str) -> int:
    with conn.cursor() as cur:
        cur.executemany(INSERT_OBSERVATION, [observation_row(o, scenario) for o in observations])
    return len(observations)


def clear_previous(conn: Any) -> tuple[int, int]:
    """Remove what earlier runs of this script wrote, and nothing else.

    Runs on every load, not only under --truncate. Rebasing moves every
    timestamp, and both the observation key and an incursion's dedup_key contain
    a timestamp, so a second run would match nothing and insert everything
    again. Clearing first is what makes re-running give the same end state.

    Scoped to what only this script writes: ``source_id = 'demo-nfz'`` and a
    ``demo_scenario`` key in detection metadata. The live runner's detections
    live in the same table and are left alone.
    """
    with conn.cursor() as cur:
        cur.execute(f"DELETE FROM {TABLE} WHERE metadata ? 'demo_scenario'")
        detections = cur.rowcount
        cur.execute("DELETE FROM observations WHERE source_id = %s", (SOURCE_ID,))
        observations = cur.rowcount
    return observations, detections


# --- listing -----------------------------------------------------------------
def fmt_outcome(pairs: list[tuple[str, str]]) -> str:
    return ", ".join(f"{sev} {zone}" for zone, sev in pairs) if pairs else "nothing"


def print_list(
    scenarios: list[dict[str, Any]], *, verify: bool, newest: datetime, spacing: float
) -> int:
    width = max(len(s["name"]) for s in scenarios)
    print(f"\n{len(scenarios)} scenarios in the no-fly-zone demo set")
    if verify:
        stamp = newest.astimezone().strftime("%a %Y-%m-%d %H:%M %Z")
        print(f"verifying at {stamp} (zone schedules use this time)")
    print("DEMO-1 is a synthetic demo zone, not real airspace.\n")

    mismatches = 0
    ends = end_times(len(scenarios), newest=newest, spacing_minutes=spacing)
    for scenario, end in zip(scenarios, ends, strict=True):
        want = expected(scenario)
        claimed = fmt_outcome(want) if want else "nothing (true negative: must not fire)"
        maybe = sorted(optional(scenario))
        if maybe:
            claimed += f"  (+ maybe {fmt_outcome(maybe)}, by time of day)"
        print(f"  {scenario['name']:<{width}}  {claimed}")
        if verify:
            got = outcome(detect(rebase(observations_of(scenario), end=end)))
            ok = matches(scenario, got)
            mismatches += 0 if ok else 1
            verdict = "OK" if ok else f"MISMATCH, got {fmt_outcome(got)}"
            print(f"  {'':<{width}}  {verdict}")
        print(f"  {'':<{width}}  {scenario['narrative']}\n")

    if verify:
        print("all scenarios match" if not mismatches else f"{mismatches} scenario(s) do not match")
    return 1 if mismatches else 0


# --- main --------------------------------------------------------------------
def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument("--list", action="store_true", help="print the scenario set and exit")
    p.add_argument(
        "--verify",
        action="store_true",
        help="with --list, run each scenario and check it gives what the manifest claims",
    )
    p.add_argument(
        "--at",
        metavar="ISO_TIME",
        help="with --verify, judge zone schedules at this time instead of now "
        "(e.g. 2026-12-07T19:00-05:00) to rehearse a demo slot",
    )
    p.add_argument("--only", metavar="NAME", help="load or list a single scenario by name")
    p.add_argument(
        "--truncate",
        action="store_true",
        help="clear this script's demo rows and stop without loading "
        "(clearing also happens on every normal run; see clear_previous)",
    )
    p.add_argument("--dsn", default=DEFAULT_DSN, help=f"database DSN (default: {DEFAULT_DSN})")
    p.add_argument(
        "--spacing-minutes",
        type=float,
        default=6.0,
        help="minutes between scenarios' end times, first scenario newest (default: 6)",
    )
    args = p.parse_args(argv)
    if args.at and not args.verify:
        p.error(
            "--at only applies to --list --verify; "
            "a load always uses now, or the page would not show it"
        )
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    quiet_demo_zone_warning()
    scenarios = load_manifest()

    if args.only:
        scenarios = [s for s in scenarios if s["name"] == args.only]
        if not scenarios:
            print(f"no scenario called {args.only!r}; try --list", file=sys.stderr)
            return 2

    if args.list:
        newest = datetime.fromisoformat(args.at) if args.at else datetime.now(UTC)
        if newest.tzinfo is None:
            newest = newest.astimezone()  # a bare time means local time
        return print_list(
            scenarios, verify=args.verify, newest=newest, spacing=args.spacing_minutes
        )

    try:
        import psycopg
    except ImportError:
        print("psycopg is not installed: pip install -e '.[db]'", file=sys.stderr)
        return 1

    now = datetime.now(UTC)
    version = build_live_detector(demo_zones=True).detector_version
    total_obs = total_found = written = 0
    misses: list[str] = []

    with psycopg.connect(args.dsn) as conn:
        gone_obs, gone_det = clear_previous(conn)
        if gone_obs or gone_det:
            print(f"cleared previous demo rows: {gone_obs} observations, {gone_det} detections")
        if args.truncate:
            conn.commit()
            print("--truncate: cleared and stopping without loading")
            return 0

        run_id = start_run(conn, DETECTOR_ID, version)
        print("zones: real FAA (klyh-local-faa.geojson) + DEMO-1 (synthetic, not real airspace)\n")
        try:
            ends = end_times(len(scenarios), newest=now, spacing_minutes=args.spacing_minutes)
            for scenario, end in zip(scenarios, ends, strict=True):
                observations = rebase(observations_of(scenario), end=end)
                total_obs += write_observations(conn, observations, scenario["name"])

                found = detect(observations)
                # Tag each finding with its scenario, so a presenter can map a
                # row on screen back to this manifest, and clear_previous can
                # find it next run.
                for d in found:
                    d.metadata["demo_scenario"] = scenario["name"]
                    d.metadata["demo_narrative"] = scenario["narrative"]

                result = persist(conn, TABLE, found, run_id=run_id, extra_columns=extra_columns)
                written += result.inserted + result.updated
                total_found += len(found)

                got = outcome(found)
                ok = matches(scenario, got)
                note = "" if ok else f"   <-- manifest expects {fmt_outcome(expected(scenario))}"
                if note:
                    misses.append(scenario["name"])
                name = scenario["name"]
                print(f"  {name:<22} {len(observations):>4} reports  {fmt_outcome(got)}{note}")

            finish_run(
                conn,
                run_id,
                status="SUCCESS",
                counts={
                    "observations": total_obs,
                    "detections": total_found,
                    "written": written,
                    "scenarios": len(scenarios),
                    "source": "demo loader",
                },
            )
            conn.commit()
        except Exception as exc:
            conn.rollback()
            # Record the failure: a FAILED heartbeat tells the page something
            # went wrong instead of quietly showing old data.
            with psycopg.connect(args.dsn) as fresh:
                finish_run(fresh, run_id, status="FAILED", counts={"error": str(exc)})
                fresh.commit()
            raise

    print(
        f"\nloaded {len(scenarios)} scenarios: {total_obs} reports, "
        f"{total_found} detections, {written} rows written"
    )
    if misses:
        print(f"WARNING: {len(misses)} scenario(s) differ from the manifest: {', '.join(misses)}")
    print("open /no-fly-zone or /cases: timestamps are rebased to now")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
