# Local SkyWatch database

A one-container Postgres (TimescaleDB + PostGIS) with the canonical
`observations` table. This is what lets you populate observations on your own
machine, run the detectors against a real database, and host a front end
locally — **without** the full SENTINEL platform and **without** the
company-confidential platform repo. Each detector team adds its own detection
table on top (see below).

It mirrors the shape of the real platform (`observations` is vendored faithfully),
so code written against this local DB moves to production unchanged.

## Start it

From the repo root:

```bash
docker compose up -d db
```

First boot creates the schema from [`db/schema/`](schema/) automatically. Connect
from your host (detectors, `psql`, a dashboard) with:

```
postgresql://skywatch:skywatch@localhost:5432/skywatch
```

Stop it (keeps your data):

```bash
docker compose down
```

Wipe it and force a fresh schema load (do this after changing any `.sql`):

```bash
docker compose down -v && docker compose up -d db
```

## What's in it

| Object | Purpose |
| --- | --- |
| `observations` | Canonical input. ADS-B rows have `domain = 'air'`, `entity_id = 'icao24:<hex>'`, position in `location`, speed/track in `sog`/`cog`; **altitude, callsign, squawk, NIC, NACp live in the `payload` JSON**. Vendored copy of the platform table — keep in sync. |

The local DB ships with `observations` only. Each detector team adds **its own**
detection table (and the shared `detector_runs` heartbeat) as a
`db/schema/0NN_*.sql` migration — the common columns and a copy-paste template are
in [`docs/live_integration/DETECTION_TABLE_COLUMNS.md`](../docs/live_integration/DETECTION_TABLE_COLUMNS.md).
Every detection table is upserted on `dedup_key` (the string form of
`air.windowing.detection_dedup_key`), so re-running a detector updates rows in
place instead of duplicating them.

## Populate `observations`

Three routes, same `observations` shape underneath:

1. **Direct CSV → Postgres (local dev).** A small loader reads a recorded
   `aircraft.json`/`data/lynchburg_adsb.csv` and inserts rows with `domain = 'air'`.
   No Kafka needed. Inserts must fill the `NOT NULL` columns `location`,
   `h3_index_res7/9` (compute with the `h3` library) and `provenance_id`.
   (`scripts/load_observations_csv.py`.)
2. **Live feed poller (mirrors the cloud).** `scripts/poll_adsb_feed.py` polls the
   SENTINEL ADS-B positions feed on a timer and upserts each aircraft's latest
   position, so the local table tracks the cloud. The feed returns
   observation-ready records (typed columns + the full envelope in `payload`); the
   poller only adds the two H3 indices and sets `domain='air'`. Idempotent on the
   envelope `event_id` (→ `raw_record_ref`). As a container:

   ```bash
   docker compose --profile poller up -d adsb-poller   # reuses the runner image
   ```

   Needs a whitelisted network (hostname is in public DNS) and the SENTINEL
   `sentinel-ca.crt` mounted read-only — never disable certificate verification.
   See [`docs/guides/ADSB_POSITIONS_FEED_GUIDE.md`](../docs/guides/ADSB_POSITIONS_FEED_GUIDE.md).
3. **Full pipeline (mirrors production).** antenna → gateway → `adsb.raw` Kafka →
   the `adsb-loader` → `observations`. Heavier; the Tech Lead runs this.

See [`docs/live_integration/`](../docs/live_integration/) for how this fits the
whole live-integration plan (the spine and the per-team guides).

## Notes

- **Config:** defaults (user/password/db `skywatch`, port 5432) are set in
  [`docker-compose.yml`](../docker-compose.yml); override with a `.env` file or
  environment variables if 5432 is taken.
- **Resources:** the image is ~1 GB on first pull and wants a couple of GB of RAM
  — fine for Docker Desktop on Windows/Mac.
- **Provisional names:** the detection table names/columns are provisional until
  confirmed with Xenith. The Tech Lead owns these migrations into the platform;
  keep this `db/schema/` and the platform's `db/schema/` in lockstep once agreed.
- **Airspace zones** for the no-fly-zone detector come from GeoJSON files, not a
  database table, so the maritime `risk_zones` table is intentionally not here.
