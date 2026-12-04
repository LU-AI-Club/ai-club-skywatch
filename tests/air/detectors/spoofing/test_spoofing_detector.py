"""Tests for the SpoofingDetector wiring.

These check the shape of the detector, not its judgement -- the rules are not
merged yet. What they prove is that the class satisfies the platform contract
and runs end to end over real fixture data without raising.

The clean-track test keeps earning its keep later: once the rules land, a
normal flight must still produce nothing.
"""

from __future__ import annotations

from contracts import DetectionContext, DetectorImplementationType

from air.detectors.spoofing.detector import SpoofingDetector


def test_metadata_matches_the_platform_contract():
    detector = SpoofingDetector()
    assert detector.detector_id == "skywatch.spoofing"
    assert detector.detector_version == "0.1.0"
    assert detector.domain == "air"
    assert detector.implementation_type is DetectorImplementationType.RULE_BASED


def test_required_data_declares_what_it_needs():
    required = SpoofingDetector().get_required_data()
    assert "adsb_position" in required.observation_types
    assert "adsb" in required.source_names
    assert "observations" in required.auxiliary_data_keys
    # Every check compares against earlier reports, so it needs history.
    assert required.lookback_hours == 1.0


def test_no_observations_produces_nothing():
    assert SpoofingDetector().detect_observations([]) == []


def test_runs_on_a_clean_fixture_without_raising(observations_from):
    """A normal flight must not raise, and must not be flagged."""
    obs = observations_from("spoofing/clean_track.json")
    assert len(obs) == 40
    assert SpoofingDetector().detect_observations(obs) == []


def test_a_teleport_is_caught_end_to_end(observations_from):
    """The whole pipeline, from observations to a platform Detection."""
    obs = observations_from("spoofing/pos_teleport.json")
    detections = SpoofingDetector().detect_observations(obs)
    assert detections
    assert "teleport_v1" in {d.metadata["gate"] for d in detections}


def test_detect_reads_observations_from_the_context(observations_from):
    """The platform entry point pulls from auxiliary_data, as the reference does."""
    obs = observations_from("spoofing/pos_teleport.json")
    context = DetectionContext(auxiliary_data={"observations": obs})
    assert SpoofingDetector().detect(context)


def test_every_positive_fixture_fires_its_gate(observations_from):
    expected = {
        "pos_teleport.json": "teleport_v1",
        "pos_impossible_turn.json": "turn_rate_v1",
        "pos_speed_contradiction.json": "speed_delta_v1",
        "pos_speed_lie_short_interval.json": "speed_delta_v1",
        "pos_vrate_contradiction.json": "vrate_delta_v1",
        "pos_integrity_collapse.json": "nic_floor_v1",
    }
    detector = SpoofingDetector()
    for fixture, gate in expected.items():
        detections = detector.detect_observations(observations_from(f"spoofing/{fixture}"))
        assert gate in {d.metadata["gate"] for d in detections}, fixture


def test_every_negative_fixture_stays_quiet(observations_from):
    """A rule that flags everything is useless; these prove it does not."""
    quiet = [
        "clean_track.json",
        "neg_tailwind_cruise.json",
        "neg_standard_turn.json",
        "neg_legal_descent.json",
        "neg_benign_gap.json",
        "neg_brief_nic_dip.json",
        "neg_ground_vehicle.json",
        "neg_sparse_track.json",
        "neg_short_interval_jitter.json",
    ]
    detector = SpoofingDetector()
    for fixture in quiet:
        detections = detector.detect_observations(observations_from(f"spoofing/{fixture}"))
        assert detections == [], fixture


def test_detect_survives_an_empty_context():
    assert SpoofingDetector().detect(DetectionContext()) == []


# ---------------------------------------------------------------------------
# Where a finding is placed on the map.
#
# The case map draws the flagged stretch from a finding's temporal bounds and
# the marker from its position, so the two have to describe the same event. In
# reappear_v1 they did not: its bounds were moved to the gap the aircraft went
# quiet in, while its position kept the shared default -- the end of the whole
# track. The marker landed past the end of the stretch it was meant to mark.
#
# Nothing caught it. The rule has never fired on live data and no test looked
# at where its finding sat, so the whole suite passed while the map was wrong.
# These two tests are that missing check.
# ---------------------------------------------------------------------------

from datetime import datetime, timedelta, timezone  # noqa: E402

from air.detectors.spoofing import build_detector  # noqa: E402
from air.models.observation import AdsbObservation  # noqa: E402

_T0 = datetime(2026, 9, 1, tzinfo=timezone.utc)


def _fix(offset_s: float, latitude: float, longitude: float) -> AdsbObservation:
    return AdsbObservation(
        icao24="a1b2c3",
        observed_at=_T0 + timedelta(seconds=offset_s),
        latitude=latitude,
        longitude=longitude,
        altitude_ft=35000.0,
        ground_speed_kt=450.0,
        track_deg=90.0,
        vertical_rate_fpm=0.0,
        nic=8,
        nacp=9,
        receiver_id="lyh-01",
    )


# Three fixes near Lynchburg, two minutes of silence, then it reappears about
# 200 nm east -- far past the ~33 nm a 1,000 kt cap allows in that time -- and
# then keeps flying. The track therefore ENDS well past where it reappeared,
# which is what makes the two positions distinguishable.
_REAPPEARED_AT = (37.0, -75.0)
_IMPOSSIBLE_REAPPEARANCE = [
    _fix(0, 37.0, -79.0),
    _fix(5, 37.0, -78.98),
    _fix(10, 37.0, -78.96),
    _fix(130, *_REAPPEARED_AT),
    _fix(135, 37.0, -74.98),
    _fix(140, 37.0, -74.5),
]


def _reappearance():
    found = build_detector().detect_observations(_IMPOSSIBLE_REAPPEARANCE)
    hits = [d for d in found if d.metadata.get("gate") == "reappear_v1"]
    assert hits, "the fixture no longer trips reappear_v1; fix the fixture, not the test"
    return hits[0]


def test_a_reappearance_is_placed_where_the_aircraft_came_back():
    centroid = _reappearance().geospatial_context.centroid
    assert (centroid.latitude, centroid.longitude) == _REAPPEARED_AT


def test_a_reappearance_is_not_placed_at_the_end_of_the_track():
    """The bug this guards, stated as itself.

    Asserted separately because the test above would also pass if the track
    happened to end where the aircraft reappeared -- which is exactly the case
    a fixture is most likely to drift into.
    """
    centroid = _reappearance().geospatial_context.centroid
    last = _IMPOSSIBLE_REAPPEARANCE[-1]
    assert (centroid.latitude, centroid.longitude) != (last.latitude, last.longitude)


def test_the_marker_sits_inside_the_stretch_the_bounds_describe():
    """The invariant the case map relies on, for this rule.

    The overlay paints the reports between the bounds and puts the marker at
    the position. If the position is outside that window the marker floats
    away from the red line, which is how the bug showed up on screen.
    """
    finding = _reappearance()
    start = finding.temporal_bounds.start_time
    end = finding.temporal_bounds.end_time or start
    centroid = finding.geospatial_context.centroid

    inside = [
        o
        for o in _IMPOSSIBLE_REAPPEARANCE
        if start <= o.observed_at <= end
    ]
    assert inside, "the bounds select no reports at all"
    assert (centroid.latitude, centroid.longitude) in {
        (o.latitude, o.longitude) for o in inside
    }
