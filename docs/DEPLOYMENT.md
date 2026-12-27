# Deployment: one local machine

> A hosted alternative on GitHub (Actions + an installable phone app) is designed in
> [GITHUB_HOSTING.md](GITHUB_HOSTING.md) and pending approval; nothing of it is built. This local
> deployment stays supported alongside it.

The radar is a single-user application with one SQLite database. This is the one recommended
deployment (ARCHITECTURE "Deployment"): **the machine you use every day, with the operating
system's task scheduler starting one scheduler tick every 15 minutes.** No server, container,
queue or cloud service is needed. A stateless CI runner is not acceptable: the database is the
source of truth and must persist.

Nothing here is enabled by default. Shipped config has every workflow `enabled: false` and
`budget.liveEnabled: false`, so the scheduler does nothing until you change both on purpose.

## How scheduling works

`npm run radar -- schedule --once --llm openai` runs one tick and exits:

1. It takes the single-scheduler lock (`workflow_leases`, id `scheduler`). If another scheduler
   holds a live lock, it exits with code 3 and runs nothing. The lock expires after
   `runner.lockSeconds` (300 s) unless renewed; a running scheduler renews it while a workflow runs.
2. Runs left `running` by a stopped process (past their deadline plus 10 minutes) are marked
   `failed` with an `interrupted:` reason. Their budget reservations stay as they are (uncertain),
   as the budget rules require. A slot the stopped scheduler was running becomes a retry.
3. For each enabled workflow it takes only the **latest** slot at or before now
   (`catchUp: "last-missed-slot"`). A laptop that was off for three days runs one Daily Pulse,
   not three. With `catchUp: "none"`, a slot runs only within `runner.freshMinutes` of its time.
4. Slots run in time order (Wednesday's daily pulse before its deep dive). Each workflow is
   idempotent per slot: a slot with a report is not run again (`done_before`).
5. A failed or cancelled run is retried after `runner.retryAfterMinutes` (30), at most
   `runner.maxAttempts` (2) times in all, then the slot is `gave_up`. The next slot starts fresh.

Slot state is stored in `schedule_slots` (migration 11), so all of this survives restarts, sleep
and reboots. Times are local times in `settings.timezone` and are DST-safe: a time that does not
exist on the spring-forward night moves to the first valid instant, an ambiguous one on the
fall-back night uses the earlier instant, and each slot runs once.

Why a tick every 15 minutes rather than a long-running process: a laptop sleeps, reboots and
loses its terminal. A short-lived tick picks up the latest missed slot on the next start, with
no process to supervise. The long-running mode (`schedule` without `--once`, one tick per
`runner.tickSeconds`, stops cleanly on Ctrl+C / SIGTERM) works too, for a machine that stays on.
Run only one of the two.

## Before enabling it

1. Run the offline checks: `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run eval`.
2. Back up the database (see below), then `npm run db:migrate`.
3. Try the scheduler offline on a scratch database:
   `npm run radar -- schedule --fixture --once --db data/scratch.db --workflow daily-pulse --workflow sunday-lab`
4. Check every source you rely on: `npm run radar -- health` (stores no records).
5. Decide, per workflow, to enable it in `config/schedules.json` (`"enabled": true`) and set
   `budget.liveEnabled: true` in `config/settings.json`. This is the decision to allow
   unattended paid calls; the budget caps in ARCHITECTURE still bind every run.
   EVALUATION requires human audit and opted-in live quality evidence before unattended paid
   mode; see `IMPLEMENTATION_STATUS.md` for what has been measured.
6. `OPENAI_API_KEY` is in `.env` in the project folder (git-ignored). The CLI reads `.env` from the
   current folder, so the task must start in the project folder.

## Windows (Task Scheduler)

Create the task from a terminal in the project folder (shown, not run by the application):

```powershell
$dir = (Get-Location).Path
New-Item -ItemType Directory -Force logs | Out-Null
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -WorkingDirectory $dir `
  -Argument '/c npm run -s radar -- schedule --once --llm openai >> logs\scheduler.log 2>&1'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'AI Research Radar' -Action $action -Trigger $trigger -Settings $settings
```

- `MultipleInstances IgnoreNew` keeps a long tick from overlapping the next one; the database lock
  enforces the same thing if a second copy starts anyway.
- `StartWhenAvailable` runs a missed tick after the machine wakes.
- It runs as your user, without administrator rights. Do not run it as a service account that
  others can read the `.env` of.
- Pause: `Disable-ScheduledTask 'AI Research Radar'`. Remove: `Unregister-ScheduledTask 'AI Research Radar'`.

## macOS / Linux (cron)

```cron
*/15 * * * * cd /path/to/ai_trend_radar_app && npm run -s radar -- schedule --once --llm openai >> logs/scheduler.log 2>&1
```

## Operating it

| Task | Command |
|---|---|
| What ran, what failed, what is missing, source problems, budget, retention | `npm run radar -- ops [--days 14]` |
| Sources and last run | `npm run radar -- status` |
| Source health (fetches, stores no records) | `npm run radar -- health` |
| Spend this month | `npm run radar -- costs` |
| Budget items needing you (overage halt, uncertain reservations) | `npm run radar -- budget`, or the Budget page of `npm run radar -- ui` |
| Prune old operational records (dry run first) | `npm run radar -- retention`, then `--apply` |
| Rerun one slot by hand (creates a new revision) | e.g. `npm run radar -- daily-pulse --llm openai --slot 2027-01-05 --force` |

A manual run while the scheduler is active is safe: per-slot leases stop two runs of the same slot,
and every paid call reserves against the shared monthly cap in one SQLite transaction.

`ops` separates published reports, slots with nothing to publish (`no_significant_updates`,
`no_suitable_paper`, `no_new_research`, `no_input`, `insufficient_evidence`), incomplete reports
(`partial`, `limited`, `withheld`, `operational_status`) and missing ones. After an overage or an
unexpected charge above a reservation, paid calls halt until reviewed; `ops` shows the halt
and its reason, and uncertain reservations (timeouts) are counted in its budget line.

To handle them, open `npm run radar -- ui` (http://127.0.0.1:4173, Budget page) or use the CLI:
fix the cause of an overage first (usually prices in `config/models.json`), then *Mark reviewed
and release halt* (`radar budget --review ID --note ...`). Settle an uncertain reservation with
the figure from the OpenAI usage page (`--settle ID --cost 0.0012 --note ...`) or as not billed.
Every action needs a note, is recorded in `budget_reviews`, and never changes a cap.

Logs are JSON lines on stdout / stderr; they never contain credentials, auth headers or full
prompts. `logs/` is git-ignored.

## Retention

`retention` deletes only operational records, in one transaction, and records a `retention` run:

| Rule | Default | Kept regardless |
|---|---|---|
| HTTP fetch log | 90 days | the newest row and the newest ETag / Last-Modified row per URL |
| Feed relevance decisions | 90 days | |
| Uncited evidence excerpts | 365 days | anything whose id appears in a claim, score brief, trend snapshot, lab, agent run or cached output; excerpts of items shown in a report or studied in a deep dive |
| Cached role outputs | 180 days | the agent run record (a later identical input calls the model again) |
| Skipped workflow runs | 30 days | runs any other record references |
| Expired run leases | immediately | |

Never pruned: research items, versions, sightings, topics, scores, claims, reports, report items,
paper texts, the budget ledger, agent runs, source health, trends and labs. Settings:
`retention` in `config/settings.json` (minimums enforced by the config schema). Retention is not
run by the scheduler; run it by hand, for example monthly.

## Backup and restore

The database is the source of truth; report files are derived from it. Back up before every
migration and before enabling the schedule:

```bash
node -e "const {DatabaseSync}=require('node:sqlite');require('node:fs').mkdirSync('data/backups',{recursive:true});new DatabaseSync('data/radar.db').exec('VACUUM INTO \'data/backups/radar-'+new Date().toISOString().slice(0,10)+'.db\'')"
```

`VACUUM INTO` makes a consistent copy while the scheduler runs. To restore, disable the task,
copy the backup over `data/radar.db` (and delete `data/radar.db-wal` / `-shm`), run
`npm run db:migrate`, then re-enable the task.

## Upgrading

Disable the task, back up, update the code, `npm ci`, run the offline checks, `npm run db:migrate`,
`npm run radar -- config:check`, then re-enable the task.
