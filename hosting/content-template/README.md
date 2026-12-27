# Research Radar: content (private)

Private data of the AI Engineering Research Radar. The code lives in the public radar repository;
the design is in its `docs/GITHUB_HOSTING.md`.

- `config/`: the radar configuration used by the hosted runs (`hosting.mode` is `hosted`).
  `budget.liveEnabled` must be `true` here before a live run; it starts as copied from the PC.
- `reports/`: every published report (Markdown and JSON), one file per date and revision, never
  overwritten.
- `site-data/`: what the phone app reads, rebuilt after every run (`radar export`).
- branch `state`: the hosted database (`radar.db.gz`), the previous run's copy and `state.json`.
  One commit, replaced by each live run.
- `.github/workflows/`: Daily Pulse, Wednesday Deep Dive, Saturday Intelligence, Sunday Lab (each
  started by hand: trial or live), Source health, and the shared `run.yml`.

Settings this repository needs (made by the owner):

- Secret `OPENAI_API_KEY` (Settings > Secrets and variables > Actions), only for live runs.
- Variables `RADAR_REPO` (owner/name of the code repository) and `RADAR_REF` (the full commit to run).
- An OpenAI account spending limit: the outer bound if a run is killed in the middle of a call.

Schedules are commented out in the workflow files: unattended paid runs stay off until the
evaluation gate is met.
