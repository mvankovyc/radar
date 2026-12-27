# AI Engineering Research Radar

Local, single-user TypeScript tool that collects AI-engineering research (arXiv, Hugging Face Daily Papers,
lab research pages, practitioner feeds and a researcher-blog watchlist), deduplicates and versions it in SQLite, and will publish verified learning reports.

**Current state: Phase 5 built offline (Sunday Lab, evaluation set, scheduler).** Collection, ranking, verification, the daily report,
the weekly paper deep dive, the Saturday trend report and the Sunday lab work end to end with an offline mock model; a scheduler, retention and an operations summary exist but no schedule is enabled. Deployment: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). Live OpenAI calls are implemented but disabled until you
configure them. See [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) and the specs in [docs/](docs/).

## Requirements

- Node.js ≥ 24 (developed on 26). Uses built-in `node:sqlite` and runs `.ts` files directly.
- npm

## Setup

```bash
npm ci
cp .env.example .env        # optional; defaults work without it
npm run db:migrate
```

Environment variables (all optional in Phase 1):

| Variable | Default | Purpose |
|---|---|---|
| `RADAR_DB_PATH` | `data/radar.db` | Live database |
| `RADAR_FIXTURE_DB_PATH` | `data/radar-fixture.db` | Database for `--fixture` runs (kept separate) |
| `RADAR_CONFIG_DIR` | `config` | Config directory |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error`; JSON logs go to stderr |
| `RADAR_REPORTS_DIR` | `reports` (fixture: `reports/fixture`) | Where report files are written |
| `OPENAI_API_KEY` | none | Only for `--llm openai` (name configurable in `config/models.json`) |

## Usage

```bash
npm run radar -- config:check                     # validate config, show source integration status
npm run radar -- collect --fixture                # offline run on synthetic fixtures
npm run radar -- collect --fixture --dry-run      # same, then roll everything back
npm run radar -- collect --cadence daily          # live: verified sources only (arXiv, OpenAI, Anthropic x2)
npm run radar -- collect --source arxiv-cs-ai --now 2026-12-20T06:00:00Z
npm run radar -- health [--fixture] [--source ID] [--categories]  # fetch+parse only; no records stored; exit 3 = attention
npm run radar -- daily-pulse --fixture             # offline Daily Pulse with the mock model
npm run radar -- daily-pulse --fixture --dry-run   # same, nothing saved, report printed
npm run radar -- daily-pulse --slot 2026-12-20 --force --max-cost 0.05
npm run radar -- wednesday-deep-dive --fixture --slot 2026-12-23   # after daily-pulse --fixture
npm run radar -- weekly-intelligence --fixture --slot 2026-12-26   # Saturday trends, after daily-pulse --fixture
npm run radar -- sunday-lab --fixture --slot 2026-12-27            # Sunday Claude Code lesson (synthetic docs fixture)
npm run radar -- lab                                               # list labs; --id ID --status in_progress, --metric NAME --value V
npm run radar -- wednesday-deep-dive --paper 2612.12345 --dry-run  # study a stored paper, save nothing
npm run radar -- schedule --fixture --once --workflow daily-pulse   # scheduler tick, offline (live: --llm openai + enabled schedules)
npm run radar -- ops [--days 14]                                   # runs, failures, missing slots, source problems, budget
npm run radar -- retention [--apply]                               # prune old operational records (dry run by default)
npm run radar -- budget                                            # overages (halt paid calls) and uncertain reservations; --review / --settle
npm run radar -- ui                                                # local page http://127.0.0.1:4173: the four reports, expenses, halt and review buttons
npm run radar -- export --out site-data                            # data for the phone app (docs/GITHUB_HOSTING.md)
npm run radar -- state:pull --from DIR                             # restore the hosted database (mirror PC / GitHub runner)
npm run radar -- hosting:prepare --out DIR                         # one-time content + state trees for GitHub; pushes nothing
npm run radar -- costs [--fixture] [--month 2026-12]
npm run radar -- status [--fixture]
npm run radar -- candidates [--fixture] [--limit 20]
```

### Collector health

Every collection run, and `radar health`, classifies each source:

| Status | Meaning |
|---|---|
| `healthy` | Structure as expected, new records found |
| `empty` | Structure as expected, nothing new in the window (genuine "no news") |
| `not_modified` | Server answered 304; structure not re-checked (`health` never sends conditional requests) |
| `degraded` | Records extracted, but a signal regressed: fewer links than this source's usual median, dates stopped extracting, some requests failed, or coverage truncated |
| `structure_changed` | Document fetched but unparseable, too few article links/entries, most links or article pages no longer yield titles, or the feed's category taxonomy changed. The adapter needs updating; the source cursor is not advanced |
| `fetch_failed` | Network/HTTP failure |
| `blocked` | Refused by URL policy or robots.txt |

The latest status per source appears in `radar status` and is stored in `source_health`.

### Feed relevance filtering (RSS)

`includeCategories` accepts an item directly. `includeKeywords` is a fallback for items outside those
categories, including uncategorized ones. `categoryAliases` maps extra names onto a category. Names are
compared lowercased, with `&` read as `and` and whitespace collapsed. `maxItems` counts only relevant items.
`health --categories` lists every feed category with its item count (`+` accepted, `-` not) and the
accepted/rejected/uncategorized totals. A category not seen before is reported once as `degraded`.
Per-item decisions are stored in `feed_item_decisions`.

Live collection contacts only hosts in each source's `approvedHosts`. arXiv requests are paced
at one every 3 seconds on a single connection, per the arXiv API Terms of Use.

## Development

```bash
npm run typecheck
npm run lint
npm test           # offline; any real network call fails the test
npm run eval       # offline evaluation dataset (30 scenarios); report in reports/evals/
```

### Models per workflow

`config/models.json` sets a model per role and may override it per workflow under `workflowRoles`
(for example a stronger model for `wednesday-deep-dive` only). Every model used needs a pricing
entry copied from the provider's official page, with `sourceUrl` and `verifiedAt`.

### Topic prefilter

`config/topics.json` routes papers by keyword phrases per topic. Optional per topic:
`titleKeywords` (terms that count only in the title, and only when the text also contains one of
`requireAny`). File-level `minCandidateScore` drops papers whose best match is too weak (0.6 =
at least one high or critical topic).

### Daily Pulse

`daily-pulse` collects the daily sources, takes unpublished candidates first seen since the previous
07:00 Europe/Prague slot, and ranks them with the Research Scout in two stages: compact score-only
batches for up to 300 candidates (20 per call, at most 15 calls), then code computes totals and a shortlist, and one
brief call describes only the top 6. Both stages are cached per version. It then verifies each
published sentence (deterministic checks, then one Fact Checker call) and writes
`reports/daily/<date>.md` and `.json` (the Markdown is rendered from the JSON). It runs at most 20
model calls and $0.15 per run.

The report also lists **every new post** first seen on the blog and vendor sources (RSS and HTML
adapters) in the window: title, source, publication date and a link to the post exactly as the
source published it. The list is complete (the topic prefilter does not apply), unranked, has no
summaries and makes no model calls; a source that failed is named as "possibly incomplete". Posts
are not sent to the Scout unless `dailyPulse.rankArticles` is `true` (default `false`). Source-level
filters you configured (for example the OpenAI category and keyword filter) still apply. Re-running a slot is skipped unless `--force` (new revision).
A synthetic example is in [examples/](examples/).

### Wednesday Deep Dive

`wednesday-deep-dive` picks the best ranked paper first seen in the 7 days before the Wednesday 07:30
slot that has not been studied yet (a new arXiv version counts as new), using scores stored by the
Daily Pulse. It reads the version's arXiv HTML full text: robots.txt checked, at least 15 s between
requests, only bounded section excerpts stored. Then the Research Analyst, Critical Reviewer, Fact
Checker, Technical Educator and a second Fact Checker pass run, within 7 calls and $1.00. It writes
`reports/deep-dives/<date>.md` and `.json`. Without full text the report is a labelled `limited`
abstract-only note. With too little verified material it is `withheld`. Every statement cites the
section of the paper it comes from.

### Sunday Lab

`sunday-lab` teaches one Claude Code lesson a week, built only from the official documentation
([docs/SUNDAY_CLAUDE_CODE.md](docs/SUNDAY_CLAUDE_CODE.md)):
- **Lesson by code.** The next lesson of `config/curriculum.json` (30 lessons in 6 levels, easy to advanced); every
  Sunday moves on. `--lesson ID` repeats or catches up a lesson.
- **Documentation by code.** The index (`llms.txt`) and the lesson's pages as Markdown, robots.txt honoured, each page
  stored with its hash; a failed fetch uses the stored copy and says so.
- **Part 1, theory (about 30 minutes).** The Technical Educator explains the sections; every paragraph cites them.
- **Part 2, lab (about 30 minutes).** The Lab Designer writes a hands-on exercise with Claude Code in a new scratch
  folder: steps, prompts to type, expected results, checks, files to create. Code withholds a lab with URLs, installs,
  destructive commands, secrets, paths outside the folder, permission bypass or unsafe hooks; wording problems
  (time, unmeasurable criteria, too few Claude Code steps, broken JSON) get one correction call.
- **Verified.** One Fact Checker call checks the theory, the self-check answers and the lab's statements about Claude
  Code against the sections; unverified text is dropped. A lesson without its lab is published as `partial`.

It writes `reports/labs/<date>.md` and `.json` and saves the lab as `not_started`. The radar never runs a lab and never
marks it done: you record progress with `npm run radar -- lab --id ID --status in_progress|completed` and measured
results with `--metric NAME --value V`. Budget: 6 calls, $0.50 (normally 3 calls).

### Saturday Intelligence

`weekly-intelligence` covers the week from the previous Saturday 08:00 slot to this one:
- **Code counts and coverage.** Code computes distinct relevant works per topic. A paper reposted on several sources, or a
  flagged near-duplicate, counts once. Code also reports collection gaps per source.
- **Week-over-week comparison.** Counts are compared with the prior week only once both weeks are tracked by the same
  sources. Until then the report says "baseline unavailable"; 30/90/180-day comparisons appear only with that much
  history.
- **Scoring.** Papers no daily run scored get at most 2 Scout batches. Scores, verified daily findings and deep-dive
  results are reused, not redone.
- **Themes.** The Trend Analyst proposes up to 5 themes and the Fact Checker verifies their observations, within 8 calls
  and $1.25. A theme needs two distinct works.
- **What code blocks or downgrades.** Adoption wording and model-computed counts are blocked. A deprecation is reported
  only from a first-party source, never commentary. `declining` and `established` labels need documented support or
  become `unknown`.

It writes `reports/weekly/<date>.md` and `.json`, with suggested reads and lab candidates for the Sunday Lab.
Weekly-only sources are collected by this command only (never by the daily run): Google Research Blog,
Latent Space, Google DeepMind publications and Anthropic Engineering (live-tested 2026-12-25). OpenReview
is not integrated yet.

### Enabling OpenAI (paid, off by default)

1. Copy `config/models.example.json` to `config/models.json`. Fill `roles.*.model` and `pricing` from
   OpenAI's official model and pricing pages, with `sourceUrl` and `verifiedAt`. Prices are integer
   microdollars per million tokens.
2. Set `budget.liveEnabled` to `true` in `config/settings.json`.
3. Put `OPENAI_API_KEY` in `.env`.
4. Run `npm run radar -- daily-pulse --llm openai --max-cost 0.05` and check `npm run radar -- costs`.
5. For the deep dive, also fill `research-analyst`, `critical-reviewer` and `technical-educator` in
   `config/models.json`, then run `npm run radar -- wednesday-deep-dive --llm openai --max-cost 0.25`.
6. For Saturday, also fill `trend-analyst`, then run `npm run radar -- weekly-intelligence --llm openai --max-cost 0.10`.

## What uses an LLM

| Task | Implementation |
|---|---|
| Fetching, parsing, dates, IDs, dedupe, versioning, keyword and category filtering, health | Code |
| Candidate selection, score totals, ordering, budgets, verification of numbers/ids/URLs, rendering | Code |
| Semantic ranking of candidates (component scores; short brief for the shortlist) | Research Scout (`agents/research-scout.md`, `agents/research-scout-brief.md`) |
| Checking that each published sentence is supported by the source excerpt | Fact Checker (`agents/fact-checker.md`) |
| Paper analysis into cited claims (problem, method, results, limitations, ...) | Research Analyst (`agents/research-analyst.md`) |
| Critique: overreach, missing baselines, comparability, generalization | Critical Reviewer (`agents/critical-reviewer.md`) |
| Lesson text, worked example and quiz from verified claims | Technical Educator (`agents/technical-educator.md`) |
| Cross-item trend themes, counterevidence and maturity labels (counts by code) | Trend Analyst (`agents/trend-analyst.md`) |
| One 60-minute lab design (safety checks and verification by code) | Lab Designer (`agents/lab-designer.md`) |

Collection itself never calls a model: a call-refusing client is wired in, so tests prove zero calls.
