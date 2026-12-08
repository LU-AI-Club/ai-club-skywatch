"""Load the curated proximity demo scenarios into the database.

Week 15, Item 1. One command that takes the scenarios listed in
``air/fixtures/proximity_demo/SCENARIOS.json``, **rebases their timestamps to
now**, writes them to ``observations``, runs the proximity detector over them,
and upserts the findings into ``proximity_detections`` -- so ``/cases``,
``/map`` and the Proximity page all light up with recent, genuine detections.

Run it::

    python scripts/add_proximity_detections.py --list            # what is in the set
    python scripts/add_proximity_detections.py --list --verify   # ...and check each fires as claimed
    python scripts/add_proximity_detections.py                   # load everything
    python scripts/add_proximity_detections.py --only head_on    # load one
    python scripts/add_proximity_detections.py --truncate        # clear ours, do not load

Why the rebasing matters
------------------------
Every API endpoint filters on ``now() - lookback`` and orders by
``last_detected_at``. The fixtures carry timestamps from September 2026, so
loaded as-is they are invisible: the page looks back 24 hours, finds nothing,
and the demo shows an empty map while the rows sit in the database.

Each scenario is shifted by **one constant offset** so its last fix lands at
about ``now()``. One offset, not per-row timestamps, because the *relative*
timing inside a scenario is the whole measurement -- a pair is only converging
because those positions are seconds apart, and t_cpa is derived from that
spacing. Rewriting timestamps independently would not move the encounter, it
would destroy it.

What it will not do
-------------------
Nothing here re-judges a detection. The detector decides; this script moves
data and records what came out. The four true negatives in the set are loaded
exactly like the rest and are *expected* to produce nothing -- that is the
point of including them.

Safe to re-run: see ``clear_previous``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

# The narratives are read aloud off this output and contain em-dashes. Windows
# consoles default to cp1252 and would print those as "?".
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (ValueError, OSError):  # a redirected or closed stream
        pass

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from air.detectors.proximity import build_detector  # noqa: E402
from air.detectors.proximity.live import extra_columns  # noqa: E402
from air.live.persistence import finish_run, persist, start_run  # noqa: E402
from air.models.observation import AdsbObservation  # noqa: E402

FIXTURES = REPO_ROOT / "air" / "fixtures"
# One directory down from the fixtures, not beside them: anything globbing
# `air/fixtures/*.json` would otherwise read the manifest as a list of
# observations. glob("*.json") does not recurse.
MANIFEST = FIXTURES / "proximity_demo" / "SCENARIOS.json"

DETECTOR_ID = "skywatch.proximity"
TABLE = "proximity_detections"
DOMAIN = "air"
DEFAULT_DSN = os.environ.get(
    "SKYWATCH_DB_DSN", "postgresql://skywatch:skywatch@localhost:5432/skywatch"
)

# Everything this script writes carries this source_id, which is what lets it
# remove its own rows and nobody else's.
SOURCE_ID = "demo"

H3_RES7, H3_RES9 = 7, 9


# --- the manifest ------------------------------------------------------------
def load_manifest() -> list[dict[str, Any]]:
    return json.loads(MANIFEST.read_text(encoding="utf-8"))["scenarios"]


def fixture_path(name: str) -> Path:
    """Find a scenario's fixture, wherever the repo currently keeps them.

    The proximity fixtures sat directly in ``air/fixtures/`` and were later
    moved into ``air/fixtures/proximity/``. The manifest names them bare, so
    look in both rather than pinning one: a checkout mid-reorganisation, or a
    teammate who has pulled on a different day, still runs this script. If a
    third location ever appears this raises naming every path it tried, which
    beats a bare FileNotFoundError naming only the one that moved.
    """
    candidates = [FIXTURES / "proximity" / name, FIXTURES / name]
    for path in candidates:
        if path.is_file():
            return path
    tried = ", ".join(str(p) for p in candidates)
    raise FileNotFoundError(f"fixture {name!r} not found; looked in: {tried}")


def observations_of(scenario: dict[str, Any]) -> list[AdsbObservation]:
    raw = json.loads(fixture_path(scenario["fixture"]).read_text(encoding="utf-8"))
    return [AdsbObservation.from_dict(r) for r in raw]


# --- rebasing ----------------------------------------------------------------
def align_to_cooldown(end: datetime, cooldown_s: float) -> datetime:
    """Move ``end`` back so a short scenario cannot straddle a cooldown period.

    The detector emits at most one alert per pair per ``alert_cooldown_s``
    window, and those windows are anchored to epoch time, not to when the
    encounter started. Rebasing puts each scenario at wall-clock *now*, so
    whether its 20 seconds of fixes land inside one period or across a
    boundary depends on the minute you happen to run this -- and a scenario
    that straddles one fires twice.

    Both counts are correct detector behaviour (an ongoing encounter *should*
    re-alert each period), but for a demo it means the same scenario is one
    case or two depending on the clock, and a reviewer reads the second row
    as a duplicate. Landing on the last second of a completed period puts the
    whole scenario in that period, so the set is the same every run.

    Scenarios longer than one period are left alone: they genuinely span
    several, and pretending otherwise would misrepresent the detector.
    """
    if cooldown_s <= 0:
        return end
    epoch = end.timestamp()
    return datetime.fromtimestamp((epoch // cooldown_s) * cooldown_s - 1, tz=timezone.utc)


def rebase(observations: list[AdsbObservation], *, end: datetime) -> list[AdsbObservation]:
    """Shift every observation by one offset so the last one lands at ``end``."""
    if not observations:
        return []
    delta = end - max(o.observed_at for o in observations)
    return [replace(o, observed_at=o.observed_at + delta) for o in observations]


# Scenarios are built around one reference point (Lynchburg), so loaded as
# they are every one lands on the same spot, several at the identical
# latitude and longitude. On the map that is one dot with the rest hidden
# underneath, and a presenter cannot point at them one at a time.
#
# Move each scenario bodily to its own place. The detector measures the pair
# against each other -- relative position, relative velocity -- so shifting a
# whole scenario changes nothing it looks at. Diagonal rather than a straight
# line so two never share a latitude. 0.09 deg is roughly 5 nm, which keeps
# the set inside one map view while leaving the dots clearly apart.
SPREAD_DEG = 0.09


def spread(observations: list[AdsbObservation], scenario_index: int) -> list[AdsbObservation]:
    """Offset a whole scenario so the demo set does not stack on one point."""
    lat_shift = SPREAD_DEG * (scenario_index % 3 - 1)
    lon_shift = SPREAD_DEG * 1.3 * (scenario_index // 3 - 0.5)
    return [
        replace(o, latitude=o.latitude + lat_shift, longitude=o.longitude + lon_shift)
        for o in observations
    ]


def remap_aircraft(
    observations: list[AdsbObservation], scenario_index: int
) -> list[AdsbObservation]:
    """Give each scenario its own aircraft addresses.

    Every proximity fixture uses the same two addresses, ``aaa001`` and
    ``bbb002``, because in a unit test one scenario runs alone. Loaded
    together they are not alone: nine scenarios would read as two aircraft
    jumping around Virginia all afternoon, the tracks on the case map would
    splice unrelated encounters together, and a presenter could not tell which
    row belongs to which story.

    Each *distinct* address in a scenario gets its own replacement, so a pair
    stays a pair. Replacements sit in the A-block (United States), matching
    what the fixtures already use.
    """
    mapping = {
        original: f"a{scenario_index:x}{index:x}b2c"
        for index, original in enumerate(sorted({o.icao24 for o in observations}))
    }
    return [replace(o, icao24=mapping[o.icao24]) for o in observations]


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
    """One ``observations`` row. Mirrors scripts/load_observations_csv.py.

    The payload is written flat, with our own field names, because that is what
    the CSV loader writes and what ``air/live/payload.py`` reads back. (The live
    poller writes the nested SENTINEL envelope instead; the reader handles both.)
    """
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
        # Scenario-qualified so two scenarios sharing an address and a clock
        # cannot collide, and so a human reading the table can see the source.
        "raw_record_ref": f"demo:{scenario}:{obs.icao24}@{obs.observed_at.isoformat()}",
    }


def write_observations(conn: Any, observations: list[AdsbObservation], scenario: str) -> int:
    with conn.cursor() as cur:
        for obs in observations:
            cur.execute(INSERT_OBSERVATION, observation_row(obs, scenario))
    return len(observations)


# --- truncate ----------------------------------------------------------------
def clear_previous(conn: Any) -> tuple[int, int]:
    """Remove what previous runs of this script wrote, and nothing else.

    **This runs on every load, not only under --truncate**, and it has to.
    Rebasing is in direct tension with deduplication: the observation key
    embeds the timestamp, and a proximity ``dedup_key`` embeds the alert's
    temporal bounds. Shifting the scenarios to a new "now" moves both, so
    nothing matches the previous run and everything inserts again -- a second
    run would silently double the demo set.

    Replacing our own rows each run is what makes re-running idempotent in the
    way that matters: the same end state, whatever was there before.

    Scoped by what this script stamps -- ``source_id = 'demo'`` on observations
    and a ``demo_scenario`` key in detection metadata. The live runner writes
    to the same table and its findings are not ours to delete.
    """
    with conn.cursor() as cur:
        cur.execute(f"DELETE FROM {TABLE} WHERE metadata ? 'demo_scenario'")
        detections = cur.rowcount
        cur.execute("DELETE FROM observations WHERE source_id = %s", (SOURCE_ID,))
        observations = cur.rowcount
    return observations, detections


# --- listing -----------------------------------------------------------------
def print_list(scenarios: list[dict[str, Any]], verify: bool) -> None:
    detector = build_detector() if verify else None
    width = max(len(s["name"]) for s in scenarios)
    print(f"\n{len(scenarios)} scenarios in the proximity demo set\n")

    for s in scenarios:
        expected = s["expect"]["severity"]
        claimed = expected if expected else "--     (true negative: must not fire)"
        print(f"  {s['name']:<{width}}  {claimed}")

        if detector is not None:
            found = detector.detect_observations(observations_of(s))
            severities = sorted({d.severity.value for d in found})
            if expected is None:
                ok = not found
                actual = "nothing" if ok else f"FIRED {severities}"
            else:
                ok = expected in severities
                actual = f"{len(found)} x {severities}"
            print(f"  {'':<{width}}  {'OK  ' if ok else 'MISMATCH  '}{actual}")

        print(f"  {'':<{width}}  {s['narrative']}\n")


# --- main --------------------------------------------------------------------
def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument("--list", action="store_true", help="print the scenario set and exit")
    p.add_argument(
        "--verify",
        action="store_true",
        help="with --list, run each fixture and check it produces the claimed severity",
    )
    p.add_argument("--only", metavar="NAME", help="load a single scenario by name")
    p.add_argument(
        "--truncate",
        action="store_true",
        help=(
            "clear this script's demo rows and stop without loading. "
            "(Clearing happens on every run anyway -- see clear_previous.)"
        ),
    )
    p.add_argument("--dsn", default=DEFAULT_DSN, help=f"database DSN (default: {DEFAULT_DSN})")
    p.add_argument(
        "--spacing-minutes",
        type=float,
        default=7.0,
        help="minutes between scenarios' end times, newest last (default: 7)",
    )
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    scenarios = load_manifest()

    if args.only:
        scenarios = [s for s in scenarios if s["name"] == args.only]
        if not scenarios:
            print(f"no scenario called {args.only!r}; try --list", file=sys.stderr)
            return 2

    if args.list:
        print_list(scenarios, args.verify)
        return 0

    try:
        import psycopg
    except ImportError:
        print("psycopg is not installed -- pip install -e '.[db]'", file=sys.stderr)
        return 1

    detector = build_detector()
    cooldown_s = float(detector.config.alert_cooldown_s)
    now = datetime.now(timezone.utc)
    total_obs = total_found = written = 0
    quiet: list[str] = []

    with psycopg.connect(args.dsn) as conn:
        gone_obs, gone_det = clear_previous(conn)  # always, not only --truncate
        if gone_obs or gone_det:
            print(f"cleared previous demo rows: {gone_obs} observations, {gone_det} detections")
        if args.truncate:
            conn.commit()
            print("--truncate: cleared and stopping without loading")
            return 0

        run_id = start_run(conn, DETECTOR_ID, detector.detector_version)
        try:
            # Spread the scenarios over the recent past rather than stacking
            # them all at `now`: a demo list where every finding shares one
            # timestamp looks like a glitch, and the newest-first ordering on
            # /cases has nothing to order by.
            for index, scenario in enumerate(reversed(scenarios)):
                end = now - timedelta(minutes=args.spacing_minutes * index)
                scenario_obs = observations_of(scenario)
                span_s = (
                    max(o.observed_at for o in scenario_obs)
                    - min(o.observed_at for o in scenario_obs)
                ).total_seconds()
                if span_s < cooldown_s:
                    end = align_to_cooldown(end, cooldown_s)
                observations = spread(
                    remap_aircraft(rebase(scenario_obs, end=end), index), index
                )

                total_obs += write_observations(conn, observations, scenario["name"])
                found = detector.detect_observations(observations)

                # Label each finding with the scenario it came from, so a
                # presenter can map a row on screen back to the manifest, and
                # so clear_previous can find them again.
                for d in found:
                    d.metadata["demo_scenario"] = scenario["name"]
                    d.metadata["demo_narrative"] = scenario["narrative"]

                result = persist(conn, TABLE, found, run_id=run_id, extra_columns=extra_columns)
                written += result.inserted + result.updated
                total_found += len(found)

                expected = scenario["expect"]["severity"]
                severities = sorted({d.severity.value for d in found})
                if expected is None:
                    status = "quiet (as expected)" if not found else f"UNEXPECTED {severities}"
                    if not found:
                        quiet.append(scenario["name"])
                else:
                    hit = expected in severities
                    missing = "" if hit else "  <-- EXPECTED SEVERITY MISSING"
                    status = f"{len(found)} x {severities}{missing}"
                print(f"  {scenario['name']:<20} {len(observations):>4} obs  {status}")

            finish_run(
                conn,
                run_id,
                status="SUCCESS",
                counts={
                    "observations": total_obs,
                    "detections": total_found,
                    "written": written,
                    "scenarios": len(scenarios),
                },
            )
            conn.commit()
        except Exception as exc:
            conn.rollback()
            # Worth recording even on failure: a FAILED run in detector_runs is
            # how the page says "something went wrong" rather than showing
            # stale data as if it were current.
            with psycopg.connect(args.dsn) as fresh:
                finish_run(fresh, run_id, status="FAILED", counts={"error": str(exc)})
                fresh.commit()
            raise

    print(
        f"\nloaded {len(scenarios)} scenarios: "
        f"{total_obs} observations, {total_found} detections, {written} rows written"
    )
    if quiet:
        print(f"{len(quiet)} correctly produced nothing: {', '.join(quiet)}")
        print("  (true negatives -- they appear as aircraft on the map, not as cases)")
    print("open /cases or the Proximity page -- timestamps are rebased to now")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
