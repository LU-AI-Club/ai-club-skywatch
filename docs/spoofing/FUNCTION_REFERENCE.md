# Spoofing detector — function reference

One concise entry per function, grouped by the file it lives in. Each function
has a docstring in the code and at least one fixture-based test; this page is
the map. The authoritative detail is always the code and its tests — when they
disagree with this page, they win.

Everything is pure Python on `AdsbObservation` dataclasses: no DB, no network,
no services in the detector path. The governing rule throughout is **abstain
over guess** — missing input returns `None`/no detection rather than inventing a
value.

---

## Pipeline, in order

```
group_by_aircraft → split_segments → build_pair_features → build_features
   → physics rules + identity rules          (each returns a reason or None)
   → scoring (anomaly_score, confidence_for, severity_for, should_abstain)
   → emit (to_detection, build_evidence, build_provenance, explanation_facts)
```

Group → split → pair is a fixed order: pairing before splitting would compute
speeds across silent gaps, the single largest source of fake findings.

---

## `features.py` — turning a stream into comparable pairs

| Function | What it does | Returns | Key note |
|---|---|---|---|
| `group_by_aircraft` | splits a mixed stream into one time-ordered track per `icao24` | `dict[icao24, reports]`, oldest first | sorts by `observed_at`, never input order — messages arrive out of order |
| `split_segments(reports, max_gap_s=60)` | breaks a track wherever it went silent too long | `list[list]` of unbroken stretches | a gap *equal* to the limit does not split (rule is "longer than"); detects nothing, just survives gaps |
| `build_pair_features(a, b, segment_id)` | what one consecutive pair implies | `SpoofingFeatureRecord` or `None` | `None` (not raise) on a zero/negative gap — out-of-order reports would imply infinite speed |
| `build_features(obs, max_gap_s)` | runs the whole feature stage over a stream | `list[SpoofingFeatureRecord]` | `segment_id` counts from 0 *per aircraft*; two records share a segment only if they also share `icao24` |
| `haversine_m(lat1, lon1, lat2, lon2)` | great-circle distance, metres | `float` | spherical earth (R=6,371,000 m); surface distance, altitude ignored; no range validation |
| `heading_delta_deg(h1, h2)` | signed turn between two headings | number in `[-180, 180)` | wraps at 360 (359→1 is +2); an exact reversal lands on −180; rules compare magnitude |

Pair arithmetic (`build_pair_features`): `dt_s` from timestamps, `dist_m` from
haversine, `implied_speed_kt = dist_m/dt_s` (×1.943844), `speed_delta_kt =
implied − reported`, `implied_vrate_fpm` from altitude change, `turn_rate_dps`
from wrapped heading change. The whole detector in one line: what the aircraft
*claims* vs what its own positions *imply*.

---

## `physics.py` — kinematic rules

Each takes a `SpoofingFeatureRecord` (+ `SpoofingConfig`) and returns a reason
string when it fires, else `None`. Missing input always abstains.

| Function | Fires when | Why the limit is where it is |
|---|---|---|
| `flag_teleport` | implied speed > `teleport_kt` (1000) | airliners reach 750–800 kt in a jet stream; fabricated positions imply thousands, so nothing real is lost at 1000 |
| `flag_turn_rate` | `abs(turn_rate) > turn_rate_dps` (10) | standard-rate turn is 3 °/s; signed in, magnitude out |
| `flag_speed_delta` | speed disagreement > larger of 50 kt / 30% | a fixed margin is a rounding error on a jet and half a trainer's cruise; event records the limit that actually applied |
| `flag_vrate_delta` | claimed climb vs altitude change disagree > `vrate_delta_fpm` (2000) minus a quantisation allowance | see altitude-quantisation note below |
| `flag_nic_floor` | integrity stays at the floor ≥ `nic_min_duration_s` (30) | GNSS jamming collapses NIC *and keeps it down*; brief dips are normal. Reads a whole segment, not a pair |
| `flag_subterrain` | reported position is below the terrain beneath it | abstains when no elevation is available rather than assuming sea level (would flag every high-altitude approach) |

**Altitude quantisation (`flag_vrate_delta`).** Altitude is reported in 25 ft
steps, so a level aircraft appears to jump a step at a time — 25 ft over 0.55 s
implies 2,727 fpm. 39% of real pairs are under 2 s apart; before this was
handled the rule fired on 16,953 of 17,733 alerts in one hour of real data.
`vrate_quantisation_fpm` returns the artefact bound (two steps) and the rule
subtracts it before comparing; the allowance shrinks as the gap grows
(1 s→3,000 fpm, 10 s→300, 60 s→50). After the fix: 981 alerts instead of 17,756,
every positive fixture still firing. Widening the threshold instead would have
hidden real disagreements at long gaps, where the measurement is most reliable.

**`flag_nic_floor` measures duration, not NIC.** Integrity is lower-is-worse
while the anomaly score assumes higher-is-worse, so scoring the NIC itself made
a total collapse (NIC 0) score the same as a reading on the limit. The event
carries *how long* integrity stayed at the floor; `lowest_nic` goes in
`details`. Never fires on `data/lynchburg_adsb.csv` (nothing drops below NIC 5);
test against `air/fixtures/spoofing/pos_integrity_collapse.json`.

---

## `identity.py` — identity / impersonation rules

| Function | Flags | Returns | Key note |
|---|---|---|---|
| `flag_coexistence` | one id reported from two places too far apart to be physical in the time between | reason naming ids, distance, gap, both receivers, or `None` | stops at first conflict; horizontal only; one `max_speed_kt` (900) for all; does **not** catch A/B/A/B ping-pong |
| `flag_pingpong` | a track bouncing between two places with every hop impossible (two transmitters, one id) | reason with hop count, avg distance, peak speed, or `None` | needs ≥ `pingpong_min_hops` (3) direction-flipping impossible hops; one plausible hop resets the run; 2D only |
| `flag_reappearance` | aircraft returns after a gap somewhere it could not have reached at max speed | reason with distance, gap, reachable radius, or `None` | the other half of `split_segments`: checks each gap boundary; can't catch an impostor who reappears *inside* the circle; a very long gap makes anywhere reachable (quiet by design) |
| `flag_identity_drift` | one id broadcasting two different callsigns in a session | reason naming id, first change, all callsigns, or `None` | blank/whitespace callsigns skipped (ADS-B pads with spaces); caller must pass one session for one aircraft |
| `flag_registry_mismatch` | observed speed/altitude beyond the FAA-registered type's envelope | reason naming tail, type, country, broken limit, or `None` | not-in-registry is normal (`None`) — FAA covers only US aircraft; callsign never compared (airlines fly under their own); margins 50 kt / 1000 ft absorb tailwind |

---

## `reference.py` — FAA registry & ICAO country blocks

| Function | What it does | Returns | Key note |
|---|---|---|---|
| `load_faa_registry(path)` | FAA registry CSV → hex→record map | `dict[str, FAARecord]`, keys lowercased | duplicate hex is a hard `ValueError`; blank hex silently skipped |
| `load_icao_blocks(path)` | ICAO country-allocation CSV → sorted ranges | `list[(start, end, country)]`, ints, inclusive | columns locked to `start_hex`/`end_hex`; `start > end` raises |
| `lookup_registration(icao24, registry)` | registry record for an address | `FAARecord` or `None` | O(1); `None` is normal for any foreign aircraft; casing/`0x`/spaces ignored |
| `country_for_icao24(icao24, blocks)` | country an address is allocated to | `str` or `None` | O(log n) binary search; `None` means "no country" (itself a signal — caller judges); blocks must be sorted |

---

## `scoring.py` — how weird, how sure, how loud

| Function | What it does | Returns | Key note |
|---|---|---|---|
| `anomaly_score(value, threshold, margin)` | how far past the limit, 0.0–1.0 | `float` | 0.5 at the limit → 1.0 a full margin beyond, saturating; a yes/no gate takes nominal 0.6 (`UNMEASURED_SCORE`) |
| `confidence_for(event, cfg)` | how trustworthy the evidence is, 0.0–1.0 | `float` | lowered by a very short gap, a thin segment, or no measurement; **not** the same question as the score |
| `severity_for(gate)` | how loud the alarm should be | `SeverityLevel` | an unknown gate returns LOW, never raises |
| `should_abstain(score, confidence, cfg)` | stay quiet instead of alerting? | `bool` | confidence alone decides — a high score can't override thin evidence |

**Score vs confidence** is the easiest thing to confuse. *Score* = how weird.
*Confidence* = how sure it's really weird. "20,000 kt from two sparse reports"
is high score, low confidence → silence. A false alarm costs more than a miss:
an analyst who gets bad alerts stops reading all of them.

Severity tiers:

| Severity | Gates | Why |
|---|---|---|
| HIGH | teleport, turn rate, subterrain, coexistence, ping-pong | limits sit beyond the possible |
| MEDIUM | speed delta, vrate delta, reappearance, registry mismatch | claim-vs-derived disagreement has innocent causes |
| LOW | nic floor, identity drift | a single soft indicator |

---

## `records.py` / `config.py` — the shared shapes

**`SpoofingFeatureRecord`** (frozen) — contract from the features lane to every
rule. Enforces its own invariants: `dt_s` must be positive (refuses to exist
otherwise), `dist_m` non-negative, `icao24` non-blank; frozen so an alert stays
interpretable next to the numbers that produced it. Optional fields are `None`
when inputs lacked them — a rule must abstain, never read `None` as zero.
Stamped with `feature_schema_version = "air-features-v1"`.

Fields the rules test: `dt_s` (s), `dist_m` (m), `implied_speed_kt`,
`reported_speed_kt`, `speed_delta_kt`, `implied_vrate_fpm`, `reported_vrate_fpm`,
`vrate_delta_fpm`, `turn_rate_dps` (signed), `agl_ft`. Plus identity/bounds
(`icao24`, `segment_id`, prev/curr timestamps and positions, `altitude_ft`,
`nic`, `nacp`, `callsign`).

**`SpoofingEvent`** (frozen) — one rule hit, carried to scoring. Carries **no
score and no severity** (computed later from `measured` vs `threshold`), so a
rule never decides its own loudness. `measured` is **always positive**.
`SpoofingEvent.to_parameters()` flattens every field except `features` (whole
records; already attached via `build_evidence`) for Detection metadata.

The agreed gate table — every rule writes these exact strings; scoring matches on them:

| gate | reason | detection_type | measured | threshold | unit |
|---|---|---|---|---|---|
| `teleport_v1` | `TELEPORT` | `position_jump` | implied speed | `teleport_kt` | kt |
| `turn_rate_v1` | `IMPOSSIBLE_TURN` | `kinematic_inconsistency` | abs turn rate | `turn_rate_dps` | deg/s |
| `speed_delta_v1` | `SPEED_DISAGREEMENT` | `kinematic_inconsistency` | abs speed delta | computed limit | kt |
| `vrate_delta_v1` | `VRATE_DISAGREEMENT` | `kinematic_inconsistency` | abs climb delta | `vrate_delta_fpm` | fpm |
| `nic_floor_v1` | `INTEGRITY_FLOOR` | `integrity_degraded` | seconds at floor | `nic_min_duration_s` | s |
| `subterrain_v1` | `BELOW_TERRAIN` | `position_implausible` | depth below ground | 0 | ft |
| `coexistence_v1` | `IDENTITY_COEXISTENCE` | `identity_coexistence` | None | None | None |
| `pingpong_v1` | `PING_PONG` | `identity_coexistence` | None | None | None |
| `reappear_v1` | `IMPOSSIBLE_REAPPEARANCE` | `position_jump` | distance from last | reachable distance | nm |
| `registry_mismatch_v1` | `REGISTRY_MISMATCH` | `identity_mismatch` | observed speed | registry max speed | kt |
| `identity_drift_v1` | `IDENTITY_DRIFT` | `identity_mismatch` | None | None | None |

For `speed_delta_v1`, `threshold` is the *effective* limit (larger of 50 kt and
30% of reported), not the config constant. Three gates carry no numbers
(`identity_drift_v1`, `coexistence_v1`, `pingpong_v1`) and take the nominal
score — scoring must handle `None` without crashing. `details` keys per gate:
`nic_floor_v1`→`lowest_nic`; `coexistence_v1`/`reappear_v1`→`gap_s`,
`reachable_nm`; `coexistence_v1`/`pingpong_v1`→`finding`;
`registry_mismatch_v1`→`registry_model`, `registry_max_speed_kt`;
`identity_drift_v1`→`callsigns`. Every event also carries `segment_id` and
`observation_count`; scoring may read only those two.

**`SpoofingConfig`** (frozen) — every limit in one place; no rule may hard-code
a number (a literal can't be swept and won't appear on the alert).
`SpoofingConfig.to_parameters()` flattens all settings onto each Detection so an
old alert stays readable after a threshold changes. (Note: there are two
`to_parameters` — one here on the config, one on `SpoofingEvent` in `records.py`.)

| Setting | Default | Why |
|---|---|---|
| `teleport_kt` | 1000 | airliners reach 750–800 kt in a jet stream |
| `turn_rate_dps` | 10 | a standard-rate turn is 3 °/s |
| `speed_delta_kt` | 50 | floor for the speed-disagreement margin |
| `speed_delta_frac` | 0.30 | …or 30% of reported, whichever is larger |
| `vrate_delta_fpm` | 2000 | above baro noise; normal climb is 1500–2500 |
| `altitude_quantum_ft` | 25 | the step altitude is reported in (change if the club antenna differs) |
| `nic_floor` | 1 | integrity at/below this is "I don't trust my position" |
| `nic_min_duration_s` | 30 | brief dips are ordinary equipment behaviour |
| `pingpong_reversals` | 3 | direction flips before it reads as two transmitters |
| `max_gap_s` | 60 | silence longer than this splits a track |
| `min_dt_s` | 0.5 | below this, timestamp error dominates |
| `min_confidence` | 0.35 | below this, abstain |

---

## `detector.py` — the integration point

| Member | What it does | Key note |
|---|---|---|
| `SpoofingDetector` | class that runs every stage in order | `implementation_type` is `RULE_BASED` and must stay so — TCE/CAATS reads it to pick governance gates. id `skywatch.spoofing`, version `0.1.0`, domain `air` |
| `detect(context)` | platform entry point | observations arrive in `context.auxiliary_data["observations"]`, **not** `context.observations` (which won't carry dataclasses) |
| `detect_observations(obs)` | runs every stage over a list | returns **nothing today, on purpose** — stages not merged yet, abstain over guess. The clean-track test doubles as the false-alarm check once rules land |
| `get_required_data()` | declares needed data | `adsb_position` / source `adsb` / aux key `observations` / 1 h lookback (every check compares against earlier reports, so history is required) |

---

## `emit.py` — building the platform Detection

| Function | What it does | Key note |
|---|---|---|
| `to_detection(event, cfg)` | builds the final `Detection` | import `Detection` from `contracts`, never redefine; never edit `contracts/`. Severity/confidence/evidence/provenance/window → fields; aircraft → `entities_involved` as `aircraft:<icao24>`; score/gate/facts/limitations → `metadata`; Trust → nowhere (TCE/CAATS owns it) |
| `build_evidence(event)` | attaches the observations that prove a finding | carries the arithmetic (`dt_s`, `dist_m`, implied/reported speeds, schema version) so a reader can redo the maths from the alert alone; must not assume a feature record exists (identity findings rest on whole tracks) |
| `build_provenance(event, cfg)` | records what produced the alert and under which settings | the whole config travels with every detection, not just the crossed threshold |
| `explanation_facts(event)` | plain sentences explaining the alert | facts only — never the words spoof/attack/threat/malicious/deliberate (the test fails if they appear); the "is this spoofing?" call belongs to TCE/CAATS |

Every alert admits its limitations: that it reports a *deviation*, not intent,
and that a single receiver can't tell an injected transmission from a corrupted
field. Identity findings add a third — FAA Privacy ICAO Address aircraft are
*authorised* to broadcast an alternate identity and look identical to
impersonation.

---

## `air/normalizers/lynchburg_csv.py` — raw CSV → `AdsbObservation`

| Function | What it does | Key note |
|---|---|---|
| `load_csv(path)` | reads a whole ADS-B CSV | streams row-by-row (`iter_observations`); unusable rows skipped silently — check the row count. Real file: 284,337 obs from 909 aircraft in <10 s |
| `row_to_observation(row)` | one row → `AdsbObservation` or `None` | **blank is not zero** — 0 ft / 0 fpm are real, so a blank cell becomes `None`. Altitude from `ag` (geometric, 100% populated) not `ab` (baro); vertical rate from `br` (85%) not `gr` (13.5%). Drops rows missing id/time/position |
| `is_direct_adsb(row)` | keep only direct receptions | drops `adsr_icao` (rebroadcast) and `tisb_other` (ground-assembled) — different timing/position semantics would trip the gates; 139 of 284,476 rows, likely a large share of false positives |
| `rc_to_nic(rc_m)` | radius-of-containment → NIC (DO-260B table) | **`rc=0` means *unknown*, not perfect** — returning 0 would trip `nic_floor_v1` on valueless rows. Real data: 86.4% NIC 8, 13.2% NIC 9 |

Column map: `h`→icao24, `timestamp`→observed_at, `la`/`lo`→lat/lon, `ag`→altitude_ft,
`gs`→ground_speed_kt, `tr`→track_deg, `br`→vertical_rate_fpm, `rc`→nic (via
`rc_to_nic`), `np`→nacp, `sq`→squawk, `f`→callsign. `receiver_id` stays `None`
(this feed has no receiver column).

---

## `scripts/evaluate_spoofing.py` — measuring the detector

The detector isn't merged yet, so these are tested against fake stand-in
detectors (one that never fires, one that always does).

| Function | What it does | Key note |
|---|---|---|
| `run_on_fixtures(detector, folder)` | runs a detector over every fixture, per-file expected-vs-actual | reads only `*.json`; truth from each row's `_label` (`positive:<gate>` anywhere in the file wins); unlabelled files report gate `unlabeled` |
| `confusion_counts(results)` | per-rule tp/fp/fn/tn | counts **files, not detections**; a file counts as caught if the detector fired at all, whichever rule fired |
| `precision_recall(counts)` | one rule's counts → (precision, recall) | pass `counts["teleport_v1"]`, not the whole dict; `None` means "no answer", not 0.0 |
| `sweep_threshold(setting, values, folder, make_detector)` | tries one limit at many values | has a 4th arg `make_detector` (no real config to build from yet); totals across every rule, not just the swept one |
| `alerts_per_hour(detections, hours)` | alerts a person would receive per hour | returns 0.0 on an empty/zero window rather than raising — the figure that decides usability; precision/recall can look fine at 400 alerts/hr |
| `attribute_false_positives(results)` | groups wrong alarms by cause, worst first | a miss is **not** a false alarm; cause taken from the fixture file name; the order to fix things in |
| `implied_speed_histogram(records, ...)` | bar chart of implied speeds with the teleport line | needs matplotlib (`eda` extras); log-scale count axis; everything ≥ `max_kt` lumped into one bar |
