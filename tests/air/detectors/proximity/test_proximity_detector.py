"""End to end on the synthetic fixtures. OWNER: Paul (detect_observations).

These only go green once every lane's function is in. That is the MVP.
Run just these:  pytest tests/air/detectors/proximity/test_proximity_detector.py -q -rxX
"""

from __future__ import annotations

import json

import pytest

from air.detectors.proximity import ProximityDetector
from contracts import Detection, SeverityLevel
from tests.conftest import FIXTURES_DIR, load_observations

FIXTURES = [
    "proximity/proximity_head_on.json",
    "proximity/proximity_diverging.json",
    "proximity/proximity_stacked.json",
    "proximity/proximity_crossing_low.json",
    "proximity/proximity_ground.json",
    "proximity/proximity_spans_window.json",
    "proximity/proximity_standard_vertical.json",
    "proximity/proximity_small_vertical_gap.json",
    "proximity/proximity_far_converging.json",
    "proximity/proximity_near_term.json",
    "proximity/proximity_terminal_altitude.json",
    "proximity/proximity_just_above_floor.json",
    # PROX-7 regression guards: cases the detector must stay quiet on.
    "proximity/proximity_far_apart.json",
    "proximity/proximity_below_5000ft.json",
]


def _expect(name):
    return json.loads((FIXTURES_DIR / name).read_text(encoding="utf-8"))[0]["_expect"]


@pytest.mark.parametrize("fixture", FIXTURES)
def test_fixture_produces_expected_detections(fixture):
    expect = _expect(fixture)
    detections = ProximityDetector().detect_observations(load_observations(fixture))
    assert len(detections) == expect["detections"], fixture
    if expect["detections"]:
        assert detections[0].severity is SeverityLevel(expect["severity"])


def test_one_encounter_is_one_detection_not_one_per_second():
    detections = ProximityDetector().detect_observations(load_observations("proximity/proximity_head_on.json"))
    assert len(detections) == 1


def test_detection_is_the_real_contract_with_two_entities():
    det = ProximityDetector().detect_observations(load_observations("proximity/proximity_head_on.json"))[0]
    assert isinstance(det, Detection)
    assert sorted(e.entity_id for e in det.entities_involved) == ["icao24:aaa001", "icao24:bbb002"]
    d = det.to_dict()  # must serialise cleanly for TCE/CAATS
    assert d["detector_id"] == "skywatch.proximity"
    assert d["metadata"]["feature_schema_version"] == "air-features-v1"
    assert d["metadata"]["baseline_or_model_version"]
    assert d["provenance"]["processing_chain"][0]["parameters"]["max_tcpa_s"] == 120.0


def test_explanation_facts_are_observations_not_conclusions():
    det = ProximityDetector().detect_observations(load_observations("proximity/proximity_head_on.json"))[0]
    facts = " ".join(det.metadata["explanation_facts"]).lower()
    for banned in ("dangerous", "violation", "unsafe", "threat", "intent"):
        assert banned not in facts
    assert "closest approach" in facts
    assert det.metadata["limitations"]


def test_head_on_predicts_the_planted_geometry():
    det = ProximityDetector().detect_observations(load_observations("proximity/proximity_head_on.json"))[0]
    ev = det.evidence[0].metadata
    assert ev["predicted_horizontal_nm"] == pytest.approx(0.2, abs=0.02)
    assert ev["predicted_vertical_ft"] == pytest.approx(200.0, abs=5.0)
    assert 30 < ev["t_cpa_s"] <= 60
