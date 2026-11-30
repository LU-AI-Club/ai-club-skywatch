"""Load the curated spoofing demo scenarios into the database.

Week 15, Item 1. One command that takes the fixtures in
``air/fixtures/spoofing/``, **rebases their timestamps to now**, writes them to
``observations``, runs the spoofing detector over them, and upserts the
resulting findings into ``spoofing_detections`` — so ``/cases``, ``/map`` and
the Spoofing page all light up with recent, genuine detections.

Run it::

    python scripts/add_spoofing_detections.py --list          # what is in the set
    python scripts/add_spoofing_detections.py                 # load everything
    python scripts/add_spoofing_detections.py --only teleport # load one
    python scripts/add_spoofing_detections.py --truncate      # clear ours, reload

Why the rebasing matters
------------------------
Every API endpoint filters on ``now() - lookback`` and orders by
``last_detected_at``. The fixtures carry timestamps from September 2026, so
loaded as-is they are invisible: the page looks back 24 hours, finds nothing,
and the demo shows an empty map while the rows sit in the database.

Each scenario is shifted by **one constant offset** so its last fix lands at
about ``now()``. One offset, not per-row timestamps, because the *relative*
timing inside a scenario is the thing the detector measures — a 5-second
teleport has to stay 5 seconds or it stops being a teleport.

What it will not do
-------------------
Nothing here re-judges a detection. The detector decides; this script moves
data and records what came out. It also never writes to another team's table:
``TABLE`` is a constant, not an argument.

Safe to re-run. Observations dedupe on
``(source_id, raw_record_ref, observed_at)`` and detections upsert on
``dedup_key``, so a second run updates in place rather than piling up.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

# The narratives are meant to be read aloud off this output, and they contain
# em-dashes and quotes. Windows consoles default to cp1252 and would print
# those as "?" -- reconfigure rather than writing flatter prose for the demo.
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (ValueError, OSError):  # a redirected or closed stream
        pass

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from air.detectors.spoofing import build_detector  # noqa: E402
from air.live.persistence import finish_run, persist, start_run  # noqa: E402
from air.models.observation import AdsbObservation  # noqa: E402

FIXTURES = REPO_ROOT / "air" / "fixtures" / "spoofing"
# In a subfolder, not beside the fixtures: scripts/evaluate_spoofing.py globs
# `air/fixtures/spoofing/*.json` and takes every file it finds as a list of
# observations. A manifest sitting there is read as a fixture and crashes the
# evaluation harness -- which is exactly what happened, and what its tests
# caught. glob("*.json") does not recurse, so one directory down is out of reach.
MANIFEST = FIXTURES / "demo" / "SCENARIOS.json"

TABLE = "spoofing_detections"
DOMAIN = "air"
DEFAULT_DSN = "postgresql://skywatch:skywatch@localhost:5432/skywatch"

# Everything this script writes carries this source_id, which is what makes
# --truncate able to remove its own rows and nobody else's.
SOURCE_ID = "demo"

H3_RES7, H3_RES9 = 7, 9


# --- the manifest ------------------------------------------------------------
def load_manifest() -> list[dict[str, Any]]:
    data = json.loads(MANIFEST.read_text(encoding="utf-8"))
    return data["scenarios"]


def observations_of(scenario: dict[str, Any]) -> list[AdsbObservation]:
    path = FIXTURES / scenario["fixture"]
    raw = json.loads(path.read_text(encoding="utf-8"))
    return [AdsbObservation.from_dict(r) for r in raw]


# --- rebasing ----------------------------------------------------------------
def rebase(observations: list[AdsbObservation], *, end: datetime) -> list[AdsbObservation]:
    """Shift every observation by one offset so the last one lands at ``end``.

    A single delta for the whole scenario. Rewriting timestamps individually —
    spreading them evenly over the last hour, say — would destroy the spacing
    the detector measures: the teleport is only impossible *because* those two
    positions are five seconds apart.
    """
    if not observations:
        return []
    latest = max(o.observed_at for o in observations)
    delta = end - latest
    return [replace(o, observed_at=o.observed_at + delta) for o in observations]


def remap_aircraft(
    observations: list[AdsbObservation], scenario_index: int
) -> list[AdsbObservation]:
    """Give each scenario its own aircraft addresses.

    Nearly every fixture uses ``a1b2c3``, because in a unit test one scenario
    runs alone. Loaded together they are not alone, and the entity-scoped
    gates key on (detector, type, entities) with no timestamp -- so a
    coexistence finding from one scenario and a coexistence finding from
    another are the *same key* and the second silently overwrites the first.

    Measured before this existed: two-transmitters lost both of its headline
    findings, coexistence_v1 and pingpong_v1, to the teleport scenario. The
    row count looked almost right (11 of 14) while the most interesting
    scenario in the set had been hollowed out.

    Each distinct address within a scenario gets its own replacement, so a
    fixture with two real aircraft stays two aircraft, and an impersonation
    fixture where two transmitters share one address keeps sharing it. The
    replacements stay inside the A-block (United States) because the identity
    rules read the country out of the address.

    Opt out per scenario with ``"_remap_icao24": false`` -- registry-mismatch
    does, because its rule has to find that exact address in the FAA sample.
    """
    originals = sorted({o.icao24 for o in observations})
    mapping = {
        original: f"a{scenario_index:x}{index:x}b2c"
        for index, original in enumerate(originals)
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
    # Scenario-qualified so two scenarios reusing the same aircraft and clock
    # cannot collide on the dedup index, and so a human reading the table can
    # see which scenario a row came from.
    raw_record_ref = f"demo:{scenario}:{obs.icao24}@{obs.observed_at.isoformat()}"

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
        "raw_record_ref": raw_record_ref,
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
    Rebasing is in direct tension with deduplication: both the observation key
    (``raw_record_ref``, which embeds the timestamp) and an event-scoped
    detection's ``dedup_key`` (which embeds ``temporal_bounds``) move every
    time the scenarios are shifted to a new "now". So nothing matches the
    previous run and everything inserts again.

    Measured before this existed: a second run took 364 observations to 728,
    and speed_delta_v1 from 3 rows to 6. Only the entity-scoped gates
    (nic_floor, coexistence) stayed put, because those key without time.

    Replacing our own rows each run is what makes re-running idempotent in the
    way that matters -- the end state is the same, whatever was there before.

    Scoped by what this script stamps: ``source_id = 'demo'`` on observations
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

    print(f"\n{len(scenarios)} scenarios in the spoofing demo set\n")
    for s in scenarios:
        expect = s["expect"]
        claimed = (
            f"{expect['severity']:<6} {expect['gate']}"
            if expect["gate"]
            else "—      (true negative: must not fire)"
        )
        line = f"  {s['name']:<{width}}  {claimed}"

        if detector is not None:
            found = detector.detect_observations(observations_of(s))
            gates = {d.metadata.get("gate") for d in found}
            sevs = {d.severity.value for d in found}
            if expect["gate"] is None:
                ok = not found
                actual = "nothing" if ok else f"FIRED {sorted(gates)}"
            else:
                ok = expect["gate"] in gates and expect["severity"] in sevs
                actual = f"{sorted(sevs)} {sorted(g for g in gates if g)}"
            line += f"\n  {'':<{width}}  {'OK  ' if ok else 'MISMATCH  '}{actual}"

        print(line)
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
            "clear this script's demo rows and stop, without loading. "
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
        print("psycopg is not installed — pip install -e '.[db]'", file=sys.stderr)
        return 1

    detector = build_detector()
    now = datetime.now(timezone.utc)
    total_obs = 0
    total_found = 0
    written = 0

    with psycopg.connect(args.dsn) as conn:
        # Always, not just under --truncate. See clear_previous.
        gone_obs, gone_det = clear_previous(conn)
        if gone_obs or gone_det:
            print(f"cleared previous demo rows: {gone_obs} observations, {gone_det} detections")
        if args.truncate:
            conn.commit()
            print("--truncate: cleared and stopping without loading")
            return 0

        run_id = start_run(conn, "skywatch.spoofing", detector.detector_version)

        try:
            # Spread the scenarios over the recent past rather than stacking
            # them all at `now`: a demo list where every finding shares one
            # timestamp looks like a glitch, and the newest-first ordering on
            # /cases has nothing to order by.
            for index, scenario in enumerate(reversed(scenarios)):
                end = now - timedelta(minutes=args.spacing_minutes * index)
                observations = rebase(observations_of(scenario), end=end)
                if scenario.get("_remap_icao24", True):
                    observations = remap_aircraft(observations, index)

                total_obs += write_observations(conn, observations, scenario["name"])
                found = detector.detect_observations(observations)

                # Label each finding with the scenario it came from, so a
                # presenter can map a row on screen back to this manifest and
                # --truncate can find them again.
                for d in found:
                    d.metadata["demo_scenario"] = scenario["name"]
                    d.metadata["demo_narrative"] = scenario["narrative"]

                result = persist(conn, TABLE, found, run_id=run_id)
                written += result.inserted + result.updated
                total_found += len(found)

                expect = scenario["expect"]
                gates = sorted({str(d.metadata.get("gate")) for d in found})
                if expect["gate"] is None:
                    status = "quiet (as expected)" if not found else f"UNEXPECTED {gates}"
                else:
                    hit = expect["gate"] in gates
                    status = f"{len(found)} finding(s) {gates}" + ("" if hit else "  <-- EXPECTED GATE MISSING")
                print(f"  {scenario['name']:<18} {len(observations):>4} obs  {status}")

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
            # The heartbeat is worth recording even on failure: a FAILED run in
            # detector_runs is how the page says "something went wrong" rather
            # than silently showing stale data.
            with psycopg.connect(args.dsn) as fresh:
                finish_run(fresh, run_id, status="FAILED", counts={"error": str(exc)})
                fresh.commit()
            raise

    print(
        f"\nloaded {len(scenarios)} scenarios: "
        f"{total_obs} observations, {total_found} detections, {written} rows written"
    )
    print("open /cases or the Spoofing page — timestamps are rebased to now")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
