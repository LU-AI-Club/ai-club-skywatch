# SkyWatch — SENTINEL Aerospace Extension

Liberty University AI Club, Fall 2026. Three student teams each build one ADS-B
detector that plugs into the existing Xenith **SENTINEL** platform. The
detectors are pure Python on plain dataclasses and test with **no database and
no services**; a Docker stack (database + API + web UI + runners) is provided to
run them against a live database. The one thing the detectors do NOT reinvent is
the output contract — they emit the real SENTINEL `Detection` (vendored under
`contracts/`) so they integrate into TCE/CAATS unchanged.

## The detectors

- **Spoofing / position inconsistency** — `air/detectors/spoofing/`
  Flags ADS-B reports that are physically implausible or internally
  contradictory: positions implying impossible speed (teleport) or turns, a
  claimed speed/climb that disagrees with the aircraft's own track, GPS-integrity
  collapse, positions below the terrain, and identity problems (one ID seen in
  two places at once, ping-pong between transmitters, impossible reappearance,
  callsign drift, registry mismatch). It compares what an aircraft *claims*
  against what its own positions *imply*.

- **Dangerous / unusual proximity** — `air/detectors/proximity/`
  Flags pairs of aircraft whose *predicted* separation at closest approach,
  assuming both hold speed and track, falls below published separation standards
  within the next ~120 s. It predicts future separation rather than measuring
  current distance. Air-domain adaptation of SENTINEL's maritime **M-003
  Proximity / Rendezvous**.

- **No-fly-zone / airspace violation** — `air/detectors/no_fly_zone/`
  Flags aircraft inside a restricted *volume* — a horizontal polygon plus an
  altitude band — while that volume is live, from FAA Special Use Airspace and
  TFRs. Pipeline: H3 coarse filter → exact containment → vertical/AGL check →
  activation → episode grouping. Air-domain adaptation of maritime **M-005 Risk
  Zone Entry**.

## Develop and test (Python)

Requires **Python 3.11 or newer**. Re-activate the venv in every new terminal;
your prompt shows `(.venv)` when it is active.

```bash
python -m venv .venv
.venv\Scripts\activate          # Windows
source .venv/bin/activate        # macOS/Linux

pip install -e ".[dev]"          # the -e matters — an editable install, see below
pytest -q
```

The `-e` (editable) install is required: without it pip copies the code into
`site-packages` and that frozen copy shadows your edits from any directory other
than the repo root.

**No-fly-zone needs more.** Its pipeline imports `shapely` and `h3`, so its
tests and CLI fail on import under `.[dev]` alone — install
`pip install -e ".[dev,nfz]"` (add `,nfz-dashboard` for the Streamlit dashboard).

### Optional dependency groups

All groups are defined in `pyproject.toml`; `pyyaml` (reading detector config) is
always installed.

| Extra | Install | For |
| --- | --- | --- |
| `dev` | `pip install -e ".[dev]"` | tests, lint, type checks (everyone's baseline) |
| `nfz` | `".[dev,nfz]"` | no-fly-zone geometry: shapely, h3, pyarrow |
| `nfz-dashboard` | `".[dev,nfz,nfz-dashboard]"` | the no-fly-zone Streamlit dashboard |
| `eda` | `".[dev,eda]"` | notebooks: pandas, pyarrow, matplotlib |
| `db` | `".[db]"` | populate the local database / run the feed poller: psycopg, h3, requests |

## Run the services (Docker)

The stack is a TimescaleDB/PostGIS **database**, a read-only **API**, a React
**web UI**, three detector **runners** (one per detector, profile `runners`), and
a live-feed **poller** (profile `poller`). The runners and poller are
profile-gated, so they start only when their profile is named.

```bash
# Start everything (db + api + frontend + runners + poller)
docker compose --profile runners --profile poller up -d --build

# Stop everything, keeping the database
docker compose down

# Stop everything AND wipe the database (forces a fresh schema load next start)
docker compose down -v
```

```bash
# Just the core app (database + API + web UI) — the common case
docker compose up -d --build
```

Once up: API docs at **http://localhost:8000/docs**, web UI at
**http://localhost:8081**. Connect to the database from your host at
`postgresql://skywatch:skywatch@localhost:5432/skywatch`.

Full pipeline walkthrough (loading data, running detectors, the poller):
[docs/guides/RUN_PIPELINE.md](docs/guides/RUN_PIPELINE.md).

## Load demo detections

With the database running (`docker compose up -d db`) and the `db` extra
installed (plus `nfz` for the no-fly-zone script: `pip install -e ".[db,nfz]"`),
these scripts seed each detector's curated demo scenarios — they rebase the
fixture timestamps to *now*, run the detector, and upsert the findings so
`/cases`, `/map` and the detector pages show recent, genuine detections. They
read `SKYWATCH_DB_DSN` (default
`postgresql://skywatch:skywatch@localhost:5432/skywatch`) and are safe to re-run.

```bash
python scripts/add_spoofing_detections.py       # load the spoofing demo set
python scripts/add_proximity_detections.py      # load the proximity demo set
python scripts/add_no_fly_zone_detections.py    # load the no-fly-zone demo set
```

Each takes the same flags: `--list` (print the set; add `--verify` to check each
fires as claimed), `--only <name>` (load a single scenario), and `--truncate`
(remove the rows this script previously wrote). The no-fly-zone script also
takes `--at <time>` to rehearse a specific demo time.

## Read next

1. **[docs/guides/DETECTOR_PLAYBOOK.md](docs/guides/DETECTOR_PLAYBOOK.md)** — how one
   detector splits into six parallel, beginner-sized lanes.
2. **[docs/guides/CONTRIBUTING.md](docs/guides/CONTRIBUTING.md)** — the branch → test → PR loop.
3. **[air/detectors/_example_altitude/](air/detectors/_example_altitude/)** — a
   complete, trivial, passing detector. Copy its **shape**.
4. **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — SENTINEL architecture and the
   repo conventions, for context.

## Layout

```
contracts/                 vendored SENTINEL Detection contract — READ ONLY
air/
  models/observation.py    AdsbObservation — the shared input contract
  normalizers/             raw ADS-B -> AdsbObservation (shared enabling work)
  windowing.py             epoch-anchored window slicer + detector runner (shared)
  live/                    live-loop spine (reader, persistence, runner)
  fixtures/                small committed test data, per detector (proximity/, spoofing/)
  detectors/
    _example_altitude/     worked reference detector (copy its shape)
    spoofing/ proximity/ no_fly_zone/   team-owned — YOU build these
configs/detectors/         per-detector YAML config
api/                       read-only HTTP API over the database
frontend/                  React web UI (talks only to the API)
db/schema/                 ordered SQL migrations (run on first DB boot)
docker/                    runner/poller image
scripts/                   CLI runners and data tools
notebooks/                 EDA
tests/                     mirrors air/, fixture-based, no services
docs/
  ARCHITECTURE.md          SENTINEL architecture + repo conventions
  guides/                  playbook, contributing, pipeline, replay, feed & frontend how-tos
  spoofing/ proximity/ no_fly_zone/   per-detector docs
  live_integration/        live-pipeline integration notes
```

## Ground rules

- Import `Detection` from `contracts/`; never redefine it.
- Every function is pure and tested on a fixture — no DB in the code path.
- When evidence is insufficient, abstain rather than guess.
- Detector confidence is about a *deviation*, not intent or threat. TCE/CAATS
  owns Trust.

## ADS-B Antennae Map
[Click Here!](https://www.airnavradar.com/stations/extrpi728073)
