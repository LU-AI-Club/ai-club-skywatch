"""Guard the no-fly-zone demo set (scripts/add_no_fly_zone_detections.py).

The demo is the one time Xenith sees this detector, and the presenter reads
each scenario's severity and narrative off the manifest. If a threshold or a
zone file changes and a scenario quietly stops producing what the manifest
claims, the presenter says "this one is HIGH" while the screen says LOW. These
tests make that a failing build instead of a surprise on demo day.

No database: the manifest is checked the same way --list --verify checks it.
It runs in about a second.
"""

from __future__ import annotations

import importlib.util
import sys
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "add_no_fly_zone_detections.py"


def _load_script():
    spec = importlib.util.spec_from_file_location("add_no_fly_zone_detections", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


loader = _load_script()
SCENARIOS = loader.load_manifest()
EST = timezone(timedelta(hours=-5))

# The zone schedules are judged at load time, so check the demo-relevant
# slots: a December weekday afternoon and evening (the Barfoot MOAs close at
# sunset), and a weekend morning.
DEMO_TIMES = {
    "dec-weekday-afternoon": datetime(2026, 12, 7, 14, 0, tzinfo=EST),
    "dec-weekday-evening": datetime(2026, 12, 7, 19, 30, tzinfo=EST),
    "dec-saturday-morning": datetime(2026, 12, 5, 10, 0, tzinfo=EST),
}


def test_manifest_has_the_week15_shape() -> None:
    """6-10 scenarios, at least three severities, at least one true negative."""
    assert 6 <= len(SCENARIOS) <= 10
    severities = {e["severity"] for s in SCENARIOS for e in s["expect"]}
    assert len(severities) >= 3, severities
    assert any(not s["expect"] for s in SCENARIOS), "needs a scenario that must stay quiet"
    assert len({s["name"] for s in SCENARIOS}) == len(SCENARIOS), "scenario names must be unique"
    for s in SCENARIOS:
        assert s["narrative"].strip(), f"{s['name']} has no narrative"


@pytest.mark.parametrize("when", list(DEMO_TIMES), ids=list(DEMO_TIMES))
@pytest.mark.parametrize("scenario", SCENARIOS, ids=[s["name"] for s in SCENARIOS])
def test_scenario_produces_what_the_manifest_claims(scenario: dict, when: str) -> None:
    observations = loader.rebase(loader.observations_of(scenario), end=DEMO_TIMES[when])
    got = loader.outcome(loader.detect(observations))
    assert loader.matches(scenario, got), (
        f"{scenario['name']} at {when}: manifest expects {loader.expected(scenario)}, got {got}"
    )


def test_every_zone_in_the_manifest_is_one_the_frontend_draws() -> None:
    """The page matches detections to polygons by zone_id. A scenario in a zone
    the frontend does not have would show up with no shape on the map."""
    import json

    drawn = set()
    for name in ("klyh-local-faa.geojson", "klyh-demo.geojson"):
        path = REPO_ROOT / "frontend" / "public" / "airspace" / name
        features = json.loads(path.read_text())["features"]
        drawn |= {f["properties"]["zone_id"] for f in features}
    named = {e["zone_id"] for s in SCENARIOS for e in s["expect"] + s.get("also_fires", [])}
    assert named <= drawn, named - drawn


def test_rebase_keeps_the_spacing_between_reports() -> None:
    """One offset per scenario: the gaps between reports are what the detector measures."""
    scenario = next(s for s in SCENARIOS if s["name"] == "p56b-fast-pass")
    raw = loader.observations_of(scenario)
    end = datetime(2026, 12, 7, 19, 0, tzinfo=UTC)
    moved = loader.rebase(raw, end=end)
    assert moved[-1].observed_at == end
    gaps = lambda obs: [(b.observed_at - a.observed_at) for a, b in zip(obs, obs[1:], strict=False)]  # noqa: E731
    assert gaps(moved) == gaps(raw)


def test_end_times_put_the_first_scenario_on_top() -> None:
    now = datetime(2026, 12, 7, 19, 0, tzinfo=UTC)
    ends = loader.end_times(3, newest=now, spacing_minutes=6)
    assert ends == [now, now - timedelta(minutes=6), now - timedelta(minutes=12)]


def test_source_id_is_not_the_spoofing_loaders() -> None:
    """add_spoofing_detections.py deletes every observation with source_id='demo'
    on each run. Sharing it would wipe our tracks, and with them the case maps."""
    assert loader.SOURCE_ID != "demo"
