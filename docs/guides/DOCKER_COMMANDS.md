# Week 15 — Everyday Commands

A short cheat sheet for getting SkyWatch running locally and loading demo data.
Run everything from the repo root (`ai-club-skywatch`).

> **First time?** The detection scripts need the project's Python dependencies.
> Create and activate the virtual environment once, then the `python` commands
> below just work.
>
> ```powershell
> python -m venv .venv
> .venv\Scripts\Activate.ps1          # Windows PowerShell
> pip install -e ".[db]"
> ```
>
> On macOS/Linux: `source .venv/bin/activate` instead of the second line.

---

## 1. Wipe the containers and their data

Stops and removes every container **and deletes the database volume**, so the
next startup begins from an empty schema. Use this when you want a clean slate.

```powershell
docker compose --profile poller --profile runners down -v
```

- `down` removes the containers and network.
- `-v` also removes the `skywatch_pgdata` volume — this is what actually erases
  the stored observations and detections. **Plain `docker compose down` keeps
  all data.**
- The `--profile` flags make sure the poller and detector runners are torn down
  too, not just the core services.

---

## 2. Bring up everything

Starts the database, API, frontend, the live ADS-B poller, and all three
detector runners. On first boot the database loads the schema automatically.

```powershell
docker compose --profile poller --profile runners up -d --build
```

- `--build` rebuilds the images; you can drop it on later runs if nothing in the
  Docker images changed.
- Services:
  - `db` — Postgres (TimescaleDB + PostGIS)
  - `api` — http://localhost:8000/docs
  - `frontend` — http://localhost:8081
  - `adsb-poller` — polls the live feed into `observations`
  - `spoofing-runner`, `proximity-runner`, `no-fly-zone-runner` — the detectors

Check that everything is up:

```powershell
docker compose --profile poller --profile runners ps
```

---

## 3. Load demo detections (the three Python scripts)

Each script loads a curated set of scenarios for one detector, rebased to *now*
so they show up in the console's 24h window and on the live map. They are safe to
re-run — each clears its own previous rows first. The database must be up
(step 2) and the virtual environment active.

```powershell
python scripts/add_spoofing_detections.py
```

```powershell
python scripts/add_proximity_detections.py
```

```powershell
python scripts/add_no_fly_zone_detections.py
```

Preview a scenario set without writing to the database with `--list` (add
`--verify` to confirm each one fires as claimed), e.g.:

```powershell
python scripts/add_proximity_detections.py --list --verify
```

Then open http://localhost:8081 (or the API at http://localhost:8000/docs) to
see the cases.

---

## 4. Rebuild the frontend after making changes

The frontend container serves a production build, so code changes only appear
after you rebuild it:

```powershell
docker compose up -d --build frontend
```

For fast day-to-day UI work, run the Vite dev server instead — it hot-reloads on
save, no rebuild needed:

```powershell
cd frontend
npm run dev
```
