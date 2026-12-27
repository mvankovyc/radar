# Hosted deployment on GitHub (Phase 6): design

Status: **approved by the user 2026-12-25** ("yes, approve all, read-only first"): the `state`
branch, the ARCHITECTURE wording, the phone-app dependencies, and the phone app read-only first.
**Built and tested locally 2026-12-26; nothing pushed, nothing run on GitHub yet** (see "What is
built" and "First push" at the end). User decisions: host the radar like Ерудит (GitHub Actions + an installable phone app on
GitHub Pages); keep the local CLI, scheduler and `radar ui` working alongside. 2026-12-25: "only one
database [makes] paid calls, the one from GitHub; [the] PC version is reusing data from it".
Repositories created by the user: `mvankovyc/radar` (code, public) and `mvankovyc/content`
(content, private: the unauthenticated GitHub API answers 404, checked 2026-12-25). The earlier
`mvankovyc/radar-copy` is public and is not used.

This document extends [ARCHITECTURE.md](ARCHITECTURE.md) (which stays authoritative for limits,
security and budget) and replaces nothing in the local deployment ([DEPLOYMENT.md](DEPLOYMENT.md)).

## Shape

- **`radar`** (public repository): the application code as today, plus the phone app (`app/`),
  built and published to GitHub Pages by a manually started workflow. It contains no reports, no
  database and no secrets. Public because free GitHub Pages needs it.
- **`content`** (private repository): the workflows that run the radar, the configuration
  (`config/`), the reports and the data the phone reads (`site-data/`), and the database on a
  separate `state` branch. Secret `OPENAI_API_KEY`.
- **Phone:** the app installs from the GitHub Pages HTTPS address, downloads `site-data/` from
  `content` with a fine-grained token entered once, and keeps it for offline reading.
- **PC (mirror):** the CLI and `radar ui` keep working, against a local copy of the hosted
  database refreshed by `radar state:pull`. The PC never makes paid calls (next section).

## State between runs

A GitHub runner starts empty, so every run restores the database first and saves it after,
including after a failure (`if: always()`). ARCHITECTURE requires persisted state; a runner
without it stays unacceptable.

- **Where:** the `state` branch of `content` holds one commit, replaced on every run
  (force-push with lease), so history does not grow by a copy of the database per run. It holds
  `radar.db.gz` (current), `radar.prev.db.gz` (the previous run's copy) and `state.json`
  (sequence number, schema version, last run, SHA-256 of the database, time).
- **Backups:** every Sunday run also attaches the database to a dated release in `content`
  (private). Keep the last 12.
- **Safety checks (code, `radar state:pull` / `radar state:push`):** integrity check and foreign-key
  check before saving and after restoring; migrations run after restoring; a copy whose sequence is
  lower than the remote one is never pushed over it; the push fails if the branch moved since the
  pull (lease), and the run then fails visibly instead of losing either copy.
- **Size:** about 13.5 MB today (smaller compressed); retention (`radar retention --apply`) keeps it
  bounded and runs monthly in the hosted Sunday workflow.

## One live database (budget)

Each database enforces its own monthly cap. Two databases making paid calls would allow twice the
spend. Rule (user decision 2026-12-25): **paid calls happen only in GitHub Actions, against the
hosted database. The PC only reuses it.**

- A setting `hosting.mode` (`local` / `mirror` / `hosted`) in `config/settings.json`. On the PC it is
  `mirror`: every `--llm openai` run is refused before any reservation, whatever `liveEnabled` says;
  `--fixture` / mock runs still work, but only on a scratch database (`RADAR_DB`), never on the
  mirror, so a pull never discards local work. `hosted` is set only inside the workflows.
- `radar state:pull` downloads the latest `state` branch copy, checks SHA-256, integrity and foreign
  keys, backs up the current local file under `data/backups/`, then replaces `data/radar.db`. The PC
  never pushes the database (no `state:push` from the PC).
- `radar ui` on a mirror shows the copy's time ("data as of ... run N") and its budget buttons write
  the same request files as the phone (into a local clone of `content`, for the user to commit
  and push); the next hosted run applies them. They never change the mirror directly.
- **Seeding (once):** the first hosted database is today's `data/radar.db` (history, sources, the
  $0.026104 spent in December), so the cap and the dedupe history carry over. `radar state:seed`
  writes `radar.db.gz` + `state.json` (sequence 1) into a local clone; the user pushes it to the
  `state` branch. After that the PC switches to `mirror`.

A run killed by GitHub mid-call (timeout, cancellation) loses that call's reservation, because the
save step may not run. Mitigations: the job timeout is longer than the workflow deadline plus the
save step; the OpenAI account spending limit (set by the user) is the outer bound; the ledger
records each reservation before dispatch, and the save step runs on failure and cancellation.

## Workflows (`content/.github/workflows/`)

- `daily.yml`, `wednesday.yml`, `saturday.yml`, `sunday.yml`: each `workflow_dispatch` with inputs
  `mode` (`mock` default / `live`), `slot` (optional date), `max_cost` (optional, only lowers);
  `schedule` lines enabled since 2026-12-27 (daily 06:00 UTC, Wednesday 06:30, Saturday and Sunday
  07:00); a scheduled start has no inputs and runs `live`.
- One `concurrency` group `radar` for all four, `cancel-in-progress: false`: never two runs at once
  (replaces the scheduler lock; per-slot leases stay).
- Steps: check out `content` and `radar` (pinned to a tag or commit), `npm ci`, the offline
  checks, `state:pull`, apply phone requests (`requests/`, step 8 of the plan), run the workflow,
  `radar ops`, export `site-data/`, `state:push`, commit reports and `site-data/` to the main branch.
- Third-party actions pinned to full commit SHAs; `permissions: contents: write` only for the job
  that commits; no secrets in logs; `OPENAI_API_KEY` only in the run step.
- Live runs require `budget.liveEnabled` in the private repository's `config/settings.json`
  **and** the `live` mode (the input, or a scheduled start).

**Unattended paid mode gate (IMPLEMENTATION_PLAN, Phase 5 test evidence):** human audit and
opted-in live quality evidence are required before unattended paid runs. **User decision 2026-12-27:**
schedules switched on before this gate is met (the human audit of 100 claims and held-out QA
scenarios do not exist; release readiness in `npm run eval` stays "not ready"). The limits still
apply on every run: the per-run caps, the $20 monthly cap, and the halt on an unreviewed overage. To
stop the schedules: set `budget.liveEnabled` false in `mvankovyc/content` (runs then fail before any
paid call) or comment out the `schedule` lines again.

## Sources from GitHub's servers

"Live-tested" today means tested from the user's connection. Each source is re-checked with
`radar health` from a runner and labelled live-tested (GitHub), blocked or unavailable in
IMPLEMENTATION_STATUS; health signals stay truthful, robots.txt is honoured, nothing is bypassed.

## Data for the phone (`site-data/`)

Written by code after every run, validated with Zod (`src/hosting/site-schema.ts`, imported by the
app unchanged): `index.json` (per section: dates, status, revision, report id, lead item), one JSON
per report (`reports/<section>/<date>-r<revision>.json`: the report's metadata and its Markdown, the
same text `radar ui` shows; *changed from the first design, which named the structured report
schemas: one renderer for all four sections instead of four, and identical text on PC and phone*),
`expenses.json` (month totals, by workflow, by model, by month, caps), `halt.json` (halt state,
open overages and uncertain reservations), `labs.json` (lab status and recorded results), and a
`manifest.json` with schema version and generation time. File names come from code.

## Phone app (`radar/app/`)

- React + TypeScript + Vite + `vite-plugin-pwa`, like Ерудит (new dependencies, pinned exactly,
  reason: installable offline phone app). Shared Zod schemas imported from `src/`, never redefined.
- Screens: Home, Daily Pulse, Wednesday Deep Dive, Saturday Intelligence, Sunday Lab,
  Configuration (expenses, halt and review state, settings summary). Hash routes, mobile first.
- Data: downloaded through the GitHub contents API with the user's fine-grained token (read-only,
  `content` only), validated with the schemas, stored in IndexedDB; offline after the first
  download. No other network access; no model calls, ever.
- Rendering: report text is untrusted; Markdown rendered without raw HTML, links only http(s), a
  strict CSP. The token never appears in URLs or logs.
- Known limit (as in Ерудит): other sites under the same `github.io` name share the origin and could
  read the stored token; host nothing untrusted there, or use a custom domain.

## Budget buttons from the phone (second step)

The phone writes a request file (`requests/<time>-<random>.json`: action, ledger id, cost or not
billed, note) to `content` with a token that may write. The next hosted run validates each
request with Zod and applies it with the same functions as `radar budget` (`via: 'phone'`), then
moves it to `requests/applied/` or `requests/rejected/` with the reason. A release button can be
pressed only for a row `halt.json` lists. Nothing is applied by the phone itself.

## Tests

State round-trip, integrity failure, older-copy refusal and lease failure; export schemas and file
names; request parsing and rejection; workflow files linted (`actionlint`, if adopted as a pinned
dev tool) and checked for pinned actions and permissions; phone app unit tests and Playwright with a
mobile viewport on fixture data only; zero network and model calls in tests; the existing suite and
`npm run eval` unchanged.

## What is built (2026-12-26, local only)

- `radar state:pull --from DIR [--replace-local]`, `radar state:push --to DIR [--init]`
  (`src/hosting/state.ts`): VACUUM INTO snapshot, integrity and foreign-key checks, gzip, SHA-256 in
  `state.json`, sequence numbers, previous copy kept, a sidecar `data/radar.db.state.json` recording
  which sequence a database came from; an older copy is never pulled over a newer one, and a
  database that did not come from the current sequence is never pushed over it.
- `hosting.mode` (`local` / `mirror` / `hosted`) in `config/settings.json`, **still `local` on the
  PC**: it switches to `mirror` only after the first push (step 8 below). On a mirror every
  `--llm openai` run is refused, commands that would change `data/radar.db` are refused (scratch
  databases with `--db` or `--fixture` still work), and `radar ui` is read-only with a "data as of"
  note.
- Stored report paths are absolute Windows paths; reports are now found by folder and file name
  under any reports folder (`relocateReportFile`), so a runner and a mirror can read them.
- `radar export --out site-data` (`src/hosting/export.ts`), and the shared expense summary
  (`src/budget/summary.ts`) now used by both the Configuration page and the export.
- `radar hosting:prepare --out DIR`: builds `DIR/content` (main branch: config with
  `hosting.mode: hosted`, report files, workflows, README, `site-data/`) and `DIR/state` (the seed,
  sequence 1) from a copy of the PC database. Trial on the live PC database 2026-12-26 (into a
  scratch folder): 14 report files, 12 site-data files (all 7 reports with their text), state
  4.16 MB compressed from 13.5 MB, schema 12; the PC database checksum unchanged and no sidecar
  written.
- Workflows (`hosting/content-template/.github/workflows/`): `daily.yml`, `wednesday.yml`,
  `saturday.yml`, `sunday.yml` (manual, mode `trial` default or `live`, optional slot and lower cost
  cap, schedules commented out), the shared `run.yml`, `health.yml` (source health from GitHub's
  servers), and `budget.yml`. Actions pinned to commit SHAs resolved from the actions' own tags on
  2026-12-26 (checkout v7.0.1, setup-node v7.2.0, configure-pages v6.0.0, upload-pages-artifact
  v5.0.1, deploy-pages v5.0.1). `.github/workflows/pages.yml` in this repository publishes the app.
- **`budget.yml` (added, not in the first design):** with the PC a read-only mirror and the phone
  buttons deferred, nothing could otherwise release a halt on the hosted database. It runs the same
  `radar budget --review / --settle` on the hosted database (state pulled, saved with the lease),
  started by hand from GitHub (browser or GitHub app) with the ledger id shown in the phone app.
- **Trial mode:** the hosted database is restored and checked, the chosen workflow runs offline on
  a scratch database with fixtures and the mock model, `site-data/` is rebuilt from the hosted
  database and committed; the hosted database is not saved. Costs nothing.
- Phone app `app/` (React 19.3.1, Vite 8.4.4, vite-plugin-pwa 2.0.0, Dexie 4.4.7, Zod 4.6.7; dev:
  Playwright 1.66.0, fake-indexeddb 6.2.9 for the storage tests, TypeScript, Vitest, types; all
  pinned exactly, the versions Ерудит already uses). Screens: Setup, Home, the four sections (dates,
  revisions, report, lab progress), Configuration (expenses by month, workflow and model; halt and
  open items read-only, with the ledger id for `budget.yml`; caps; schedules), Settings
  (disconnect). Build: 132 KB gzipped; CSP `script-src 'self'`, `connect-src
  https://api.github.com`. npm reports one deprecated transitive build tool (`glob@11`, through the
  PWA tooling), the same as in Ерудит.

## First push (user actions; nothing here has been done)

1. Prepare: `npm run radar -- hosting:prepare --out D:\Projects\radar-hosting` (it only reads the PC
   database; `radar ui` may keep running).
2. Code: commit this repository (`.gitignore` keeps `.env`, `data/`, `reports/` out) and push it to
   `mvankovyc/radar`. Note the commit id.
3. Content: in `radar-hosting/content`: `git init -b main`, commit everything, push to
   `mvankovyc/content` branch `main`. In `radar-hosting/state`: `git init -b state`, commit, push to
   `mvankovyc/content` branch `state`.
4. `mvankovyc/content` settings: secret `OPENAI_API_KEY`; variables `RADAR_REPO` =
   `mvankovyc/radar`, `RADAR_REF` = the commit id from step 2. Leave `budget.liveEnabled` false
   until a live run is approved.
5. `mvankovyc/radar` settings: Pages, source "GitHub Actions"; then Actions > Publish phone app >
   Run workflow. The app's address is `https://mvankovyc.github.io/radar/`.
6. A fine-grained token: only `mvankovyc/content`, Contents read-only; enter it in the app once.
7. Content repository: Actions > Source health, and Actions > Daily Pulse with mode `trial`.
8. PC to mirror: `git clone --branch state https://github.com/mvankovyc/content.git
   D:\Projects\radar-state`, set `hosting.mode` to `mirror` in `config/settings.json`, then
   `npm run radar -- state:pull --from D:\Projects\radar-state --replace-local` (the PC file is
   backed up first). Later refreshes (the branch is replaced
   each run): `git -C D:\Projects\radar-state fetch` and `git -C D:\Projects\radar-state reset
   --hard origin/state`, then `state:pull` again (stop `radar ui` first: it holds the file open).
   For `radar ui` to show the reports, clone the main branch too and set `RADAR_REPORTS_DIR` to its
   `reports` folder.
9. A first live run (only with explicit approval): set `budget.liveEnabled` true in the content
   repository, Actions > Daily Pulse, mode `live`, with a `max_cost`.
