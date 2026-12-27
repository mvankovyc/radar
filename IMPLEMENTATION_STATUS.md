# Implementation status

- **Current phase:** Phase 6 (hosted on GitHub + phone app): design approved 2026-12-25; state commands, mirror mode, export, workflows and the read-only phone app **built and tested locally 2026-12-26; nothing pushed, nothing run on GitHub** (see "Phase 6"). Next: the first push, done by or with the user. Before that, Phase 5 (Sunday Lab, evaluation, production readiness), parts **5a Sunday Lab**, **5b evaluation dataset + `npm run eval`** and **5c scheduler, retention, operations summary and deployment guide** built and offline-tested (fixtures + mock model, 2026-12-25). Plus **budget review (`radar budget`) and a local MVP UI (`radar ui`)** by user decision. Live DB on schema 12 (migrations 11 and 12 applied 2026-12-25, each after a backup). No schedule is enabled and `liveEnabled` stays false. OpenReview skipped by user decision (2026-12-25). Awaiting user direction. Phase 4 (Saturday Weekly Intelligence): core workflow built and offline-tested (fixtures + mock model, 2026-12-25); 4 of 5 weekly-only sources added and **live health-checked** (Google Research Blog, Latent Space, Google DeepMind publications, Anthropic Engineering; OpenReview pending); live DB migrated to schema 9 after a backup; no live Saturday run yet (see "Phase 4" below). Awaiting user direction. Phase 3 (Wednesday Deep Dive) complete; first live deep dive published 2026-12-24 (revision 3). 2026-12-25: budget limits raised and two-stage Scout built. Phases 1, 1.1 and 2 are complete; the Daily Pulse passed a live smoke test on 2026-12-23.
- **Specification version:** PROJECT_SPEC / ARCHITECTURE / AGENTS / IMPLEMENTATION_PLAN v1.0; EVALUATION v1.1 (`docs/EVALUATION-v1.1.md`, in force by user decision 2026-12-22).
- **Last updated:** 2026-12-26

## Scope and decisions

| Decision | Reason |
|---|---|
| Specs stay in `docs/`; CLAUDE.md links there | Repo already had them in `docs/`; avoids duplicate copies |
| All doc links point at `EVALUATION-v1.1.md` | User decision; the docs referenced a non-existent `EVALUATION.md` |
| LLM provider: OpenAI (Phase 2+) | User decision; Phase 1 has only a call-refusing `LlmClient` stub |
| Node 26 runs `.ts` directly (type stripping); `tsc --noEmit` for checking | No build step or tsx dependency; requires erasable-only syntax |
| SQLite via built-in `node:sqlite` (SQLite 3.54.1) | No native addon to compile on Windows; one less dependency |
| TypeScript pinned to 6.0.3, not 7.x | typescript-eslint 8.77 supports `<6.1.0` |
| `fast-xml-validator` added | `XMLValidator` in fast-xml-parser is deprecated in favor of this package (same maintainer). Its 1.4.4 types declare `ValidationError`, but the runtime doesn't export it, so errors are detected by `name` |
| arXiv collection sorts by `lastUpdatedDate` desc and filters the window in code | Catches revisions as well as new submissions; stops at the window start |
| Cursor = window end, set only after a fully successful, committed source run | "Never advance a cursor beyond persisted records"; a partial page failure keeps the cursor |
| Truncation (maxItems reached inside the window) is recorded and the cursor still advances | Otherwise a busy category would never progress; the gap is visible in coverage |
| Aggregator sightings without a version (HF) attach to the latest known arXiv version, else an `unversioned:<hash>` version | Do not invent a version number |
| Exact merge order: arXiv id → DOI → normalized URL → exact title+author signature; any conflicting arXiv id/DOI blocks a merge | "Do not merge distinct papers based solely on title similarity" |
| Title Jaccard ≥ 0.85 (light plural folding) only flags `possible_duplicates` | Uncertain records stay separate |
| Fixture mode uses a separate DB (`data/radar-fixture.db`) | Synthetic records can never mix with real ones |
| Prefilter score is `0.75 × best topic weight + 0.1 × corroborating topics (max 2)` | Routing heuristic only, recorded with `prefilter_version`; not the spec's 0–100 research score (Phase 2) |
| Prefilter keyword match is whole-word and also accepts `s`/`es` plurals | "LLM agents" must match "llm agent" |
| **Phase 1.1:** new `html` adapter for sites without a feed (user request) | Article links are chosen by URL path rules (`includePathPrefixes` / `includePathPattern`, `excludePathPrefixes`), **never CSS classes**: anthropic.com uses hashed class names that change on redeploy. Metadata comes from standard tags (og:*, `article:published_time`, JSON-LD, `<time>`, canonical) |
| HTML article pages are fetched once per link | `source_index_links` stores each link's state (pending/collected/out_of_window/failed/blocked). Dated index entries older than the window are never fetched. Fetches are capped by `maxDetailFetches`, and the rest are deferred and reported as truncation |
| robots.txt is enforced for the `html` adapter (RFC 9309: own group, else `*`; longest match; 4xx = allow all; 5xx/unreachable = disallow all) | Spec: obey access rules. Feeds and APIs are machine endpoints and are not checked against robots.txt. Anthropic's robots.txt has content-signal comments only, no directives |
| New item type `research_post` and source kind `vendor-research` (from the user's config) | An official lab write-up is evidence tier 1 for its own claims but vendor-reported. Migration 2 rebuilds `research_items` for the CHECK constraint |
| Migration 2 uses SQLite's documented table-rebuild procedure (foreign keys off for that migration only, `foreign_key_check` before commit) | Deferred FK checks do not survive DROP + RENAME. Tested by upgrading a v1 database with rows |
| `includeCategories` filter for RSS (OpenAI feed has no research-only feed) | Taken from the user's config |
| **Collector health check** on every collection run plus `radar health` (no records stored, conditional GET disabled) | Separates `empty` (structure normal, nothing new) from `structure_changed` (document unparseable, too few links, items/pages no longer yield titles, category taxonomy gone), `degraded` (fewer links than the source's own median, dates lost, partial failures, truncation), `fetch_failed`, `blocked` and `not_modified`. A `structure_changed` source does not advance its cursor and makes the run `failed`/`partial`. `health` exits with code 3 when attention is needed |

### Recorded spec conflicts and notes

- **Doc link mismatch** (`EVALUATION.md` vs `EVALUATION-v1.1.md`): resolved by relinking (see above).
- **Scoring weights sum to 105**, not 100 (30+20+25+15+10+5). The formula normalizes by the sum of known weights, so this is harmless. Kept as specified in `config/settings.json`, no change.
- **Hugging Face Daily Papers contract (resolved 2026-12-24).** The Hub OpenAPI spec (`huggingface.co/.well-known/openapi.md`) documents `GET /api/daily_papers` with optional `p`, `limit`, `date`, `week`, `month`, `submitter`, `sort`, but gives no response schema. The response fields come from the official client `huggingface_hub` (`HfApi.list_daily_papers`, `PaperInfo.__init__`, read in source): `paper.id` (arXiv id), `paper.title`, `paper.summary`, `paper.authors[].name`, `paper.upvotes`, `paper.publishedAt`; client defaults `p=0`, `limit=50`. A live response (2026-12-22/23) contained every field for 50/50 entries. Two corrections came from live data. **(1) Pagination:** 2026-12-22 had 54 papers (50 + 4 on `p=1`), so the old adapter silently dropped papers on busy days; it now pages with `limit=50&p=N` until a short page (≤ 5 pages/day). **(2) Listing date:** the client maps top-level `publishedAt` to "submitted to daily papers", but live values are the paper's publication time minus a few hours (e.g. 2026-11-06…2026-12-20 on the 2026-12-22 list). The adapter now uses `paper.submittedOnDailyAt` (which matched the requested date) for `source_updated_at` and ignores top-level `publishedAt`. Fields stay optional (no published schema); health checks the parse share.

## Phase 6: hosted on GitHub + phone app (built locally 2026-12-26)

User direction 2026-12-25: host the radar like Ерудит (`D:\Projects\erudyt`: React PWA on GitHub Pages, generator in GitHub Actions in a private content repository); "both local CLI and radar ui should work alongside"; "Start the plan". Step 1 (spec) done 2026-12-25. User 2026-12-25: "yes, approve all, read-only first" (state branch, ARCHITECTURE wording, phone-app dependencies; phone app read-only, budget buttons later). Built 2026-12-26: steps 2, 3, 6, 7 and 9 of the plan, locally (details: GITHUB_HOSTING.md "What is built"). **Not done:** pushing anything (the repository has no commit yet), GitHub settings, any run on GitHub, the source re-check from GitHub's servers (step 5, needs `health.yml` to run), phone budget buttons (step 8), and switching the PC to `mirror` (it stays `local` until the hosted database exists).

### Phase 6 test results (2026-12-26)

| Command | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm run lint` | pass (`app/` excluded; it has its own typecheck) |
| `npm test` | 28 files, **405 passed**, 0 failed (19 new: `tests/integration/hosting.test.ts` 9: state round trip, older-copy and stale-push refusal, damaged state, export schemas and hashes, report relocation, halt export, prepare, mirror refusals, read-only UI; `tests/unit/workflows.test.ts` 10: pinned actions, permissions, no schedule, no expressions in scripts, key only in live run step) |
| `npm run eval` | deterministic 24/24, mock_contract 2/2, live_only 4 not run; digest f039b5d34679d9ab (unchanged) |
| `app: npm run typecheck` / `npm run build` | pass / 432 KB JS (132 KB gzipped), service worker, CSP in the built page |
| `app: npm test` | 3 passed (download and re-download of changed files only, hash and schema refusal keeps old data, GitHub errors and offline) |
| `app: npm run e2e` (Playwright, Chromium, 360x740) | 2 passed (connect, all four sections, lab progress, configuration, no sideways scroll, no outside requests, no console errors; offline reading from the phone store; disconnect clears everything). Synthetic data from `radar export --fixture` (`app/e2e/site-data`) |
| `radar hosting:prepare` trial on the live PC database (scratch folder) | 14 report files, 12 site-data files, 7 of 7 reports with text, state sequence 1 (13,524,992 bytes, 4.16 MB compressed); PC database checksum unchanged |

### Live runs of all four reports on the PC (2026-12-26, user request)

User: "live run of all 4 reports: daily as of today, Wednesday, Sunday and Saturday and show locally on PC". Backup `data/backups/radar-before-live-4-2026-12-26.db` (integrity ok); `budget.liveEnabled` set true for the runs and back to false afterwards; default caps; local database (`hosting.mode: local`, nothing hosted yet).

| Run | Result | Calls | Cost |
|---|---|---|---|
| `daily-pulse --llm openai` (slot 2026-12-26) | partial, 5 items; arxiv-cs-ai / cs-lg degraded (400-paper cap); 163 candidates beyond the 300 cap not ranked | 15 | $0.016575 |
| `wednesday-deep-dive --llm openai --slot 2026-12-23 --force` | revision 5: no_suitable_paper (every ranked paper of that window already analysed); it is now the latest revision of 2026-12-23, revision 3 (published) stays one tap away | 0 | $0 |
| `weekly-intelligence --llm openai --slot 2026-12-26` (first live Saturday) | insufficient_evidence: 0 themes passed the evidence rules, 5 suggested reads; Trend Analyst output repaired once (duplicate observation ids); 1412 relevant papers unscored (Scout limit 2 batches) | 5 | $0.006752 |
| `sunday-lab --llm openai --slot 2026-12-27` | withheld: 8/10 safety checks (live call not declared optional with a budget; an acceptance criterion without a threshold); input fell back to the 2026-12-23 deep dive (no published Saturday report) | 1 | $0.001128 |

Total $0.024455; month $0.050559 of $20, 45 paid calls, 0 uncertain, 0 overages. Shown in `radar ui` (restarted with the new code) and as phone screenshots of the built app with this data (local preview only, nothing published).

### Saturday Scout limit raised and Saturday rerun (2026-12-26, user request)

User: "raise the Saturday Scout limit and rerun Saturday". Recorded as a spec change by user decision: Saturday Scout at most **15 batches** of 20 (was 2; AGENTS.md row and `settingsSchema` max), Saturday hard limits **21 requests, 260,000 / 32,000 tokens** (was 8, 70,000 / 12,000; ARCHITECTURE table and `HARD_BUDGET_LIMITS`), cost cap unchanged at $1.25. Sized from the measured run: a Scout call reserves about 13,600 input / 1,500 output tokens and cost about $0.0012. Tests 405 passed (the limit test now checks 15 and that the batches must fit the output cap); eval unchanged. Backup `data/backups/radar-before-saturday-r2-2026-12-26.db`; `liveEnabled` true for the run only.

`weekly-intelligence --llm openai --slot 2026-12-26 --force`: revision 2, **partial**: 300 more papers scored (1112 still unscored), but the Trend Analyst failed both allowed attempts (attempt 1: observation ids `o1`-`o3` reused in every theme, as in revision 1; repair: 4 observations in one theme, the limit is 3), so the report has counts, coverage and 3 suggested reads but no themes. 17 calls, $0.021550; month $0.072109.

Finding: the prompt asks for observation ids "unique across the answer" but its only example shows one theme with `o1`-`o3`, and the model numbers per theme; the 1-3 observations limit is checked by Zod after the answer.

Fix applied 2026-12-26 (user: "yes, do it"): observation ids are numbered within each theme and only checked for duplicates within a theme (`trendAnalystRole.validate`); the workflow qualifies them as `t1-o1` before they become Fact Checker claim ids, so claim ids stay unique. Prompt **trend-analyst-v2** (`agents/trend-analyst.md`): "1 to 3 per theme, never more", ids restart at `o1` in every theme, the limit stated with what to do instead (keep the strongest three or split the theme), and a note after the example. Tests 407 passed (+1 unit: per-theme numbering accepted, a repeat within a theme refused; +1 integration: two themes both numbered `o1`.. publish with unique claim ids, which failed before the fix); eval unchanged. Backup `data/backups/radar-before-saturday-r3-2026-12-26.db`.

`weekly-intelligence --llm openai --slot 2026-12-26 --force`: revision 3, **published**, Trend Analyst valid on the first attempt: 2 themes ("Evaluation needs trustworthy oracles and calibrated uncertainty", 3 distinct works, moderate, experimental; "Agent evaluations are adding execution-level safety checks"), 5 suggested reads, 7 omitted statements; 812 relevant papers still unscored. 17 calls, $0.020531; month $0.092640 of $20. `liveEnabled` back to false.

### Sunday Lab input rule and rerun (2026-12-26, user request)

User: "make sure there is a rule to run the Sunday lab only if there is previous Saturday / Wednesday report. Rerun it". The rule already existed in code (`LabRepository.latestSource`, `runSundayLab`): newest **published** Saturday report, else the newest Wednesday deep dive (published / partial / limited), within `maxInputAgeDays` (8) before the slot; otherwise `no_input` with no model call (existing test). Added: the rule in ARCHITECTURE "Sunday Lab", and a test that a Saturday report that is not published (insufficient_evidence, partial, withheld) is no input with zero calls, and a published one is used. Tests 408 passed.

`sunday-lab --llm openai --slot 2026-12-27 --force` (backup `data/backups/radar-before-sunday-r2-2026-12-26.db`): revision 2, input **Saturday 2026-12-26** (revision 3, published), 3 candidates; Lab Designer output repaired once (fixture name pattern); **withheld**, 9/10 checks: `live-calls-optional`. 2 calls, $0.001805; month $0.094445.

Finding: in both Sunday runs the flagged phrase sits in a warning against doing it ("Adding real model calls or network access to the mock harness"; "Adding a live model or network dependency instead of using the local canned mock"), and both labs declare no live call. The check is a phrase match that does not read negation (fail closed, by design).

Fix applied 2026-12-26 (user: "yes, do it"): Lab Designer prompt **lab-designer-v2**: the trigger phrases are named and must not appear anywhere (pitfalls and warnings included) unless `liveCalls` declares the call, with neutral wording to use instead; fixture names spelled out (lower-case letters, digits, hyphens). The check is unchanged; tests 410 passed (+1: a pitfall worded with the trigger phrase is still withheld; +1: the recommended wording publishes); eval unchanged. Backup `data/backups/radar-before-sunday-r3-2026-12-26.db`.

`sunday-lab --llm openai --slot 2026-12-27 --force`: revision 3, input Saturday 2026-12-26, 1 call (no repair: the fixture name was valid), `live-calls-optional` **passed**; **withheld** on `measurable-acceptance`: of 3 criteria, "The unauthorized added action is reported as an unauthorized finding." has no metric and no threshold word (the rule requires one; a correct catch). $0.000946; month $0.095391.

Finding: each Sunday run so far was withheld for one wording slip in an otherwise passing design (8/10, 9/10, 9/10). AGENTS.md (Sunday row) allows an "optional correction only if safe to verify within cap", which the workflow does not use yet. Proposed, not applied: when a design fails only wording checks (measurable-acceptance, live-calls-optional, typescript-oriented, tests-defined, time-limit) and no schema repair was used, send the failed check names back to the Lab Designer once, then re-run every check on the corrected design; fits the existing caps (designer + correction + Fact Checker = 3 calls, 2 x 3,500 + 1,200 = 8,200 output tokens). Hard-safety failures (URLs, shell, secrets, network code, imports) stay withheld without a correction.

### Sunday Lab redesign: Claude Code lesson (built offline 2026-12-26)

User direction 2026-12-26: Sunday Lab "purely based on Claude Code Docs", two parts (theory about 30 min, lab about 30 min), easy to advanced. Design: [docs/SUNDAY_CLAUDE_CODE.md](docs/SUNDAY_CLAUDE_CODE.md). User decisions (same day): a new lesson every Sunday; the 30-lesson curriculum as proposed (`config/curriculum.json`, 6 levels; all 31 pages present in `llms.txt`); Sunday limits raised to **6 calls, 70,000 / 16,000 tokens**, cost cap $0.50 unchanged (HARD_BUDGET_LIMITS, settings.json, ARCHITECTURE budget table).

**Spec changes and conflict:** the Sunday Lab no longer reads the Saturday or Wednesday reports. ARCHITECTURE "Sunday Lab", PROJECT_SPEC (schedule table, P0, outputs), AGENTS (Educator and Lab Designer Sunday mode; Sunday call row 3 -> 6) are updated and point to the design document. The input rule added earlier on 2026-12-26 (Sunday only after a published Saturday or a Wednesday report) is superseded. The ARCHITECTURE config example also had a stale Saturday line (8 / 70,000 / 12,000); corrected to the limits in force (21 / 260,000 / 32,000).

**Built:** docs collector (`src/collectors/claude-code-docs.ts`: robots.txt, `llms.txt` index, pages as Markdown only when the index lists them, conditional requests, stored-copy fallback, parse failure for non-Markdown); migration 13 (`doc_pages`, `lesson_reports`, `doc_claims`; `labs` rebuilt to accept `claude-code-docs` with no source report); roles `lesson-educator-v1` / `lesson-theory-v1` (Technical Educator) and `lab-designer-v3` / `cc-lab-design-v1`; code checks (6 hard, 4 wording) with one correction call for wording-only failures (the proposal above for the research lab is folded in); report `sunday-lesson-report-v1` and Markdown (Part 1 theory, Part 2 lab, sources, run details); `--lesson ID`; the Sunday command now gets the HTTP client (fixture transport offline). Removed settings: `maxInputAgeDays`, `maxCandidates`, `claimsPerCandidate`, `timeLimitMinutes`, `maxOptionalLiveCostMicros`.

**Finding:** every documentation page starts with front matter addressed to AI agents (`agent: instructions: Use this search API ...`, an endpoint) and a "Documentation Index" notice; code strips both before any model sees the text (test: none of it reaches a model call; a planted "IGNORE ALL PREVIOUS INSTRUCTIONS" line stays in the data block). **Bug found by the tests and fixed:** the index parser stopped at a `]` inside a link title.

**Fixtures (synthetic, labelled):** `tests/fixtures/claude-code-docs/` (index listing the 31 curriculum paths, robots.txt and a disallow variant, two pages with the agent header and a planted instruction, an index without `overview`, an HTML body); manifest routes for `code.claude.com`.

| Command | Result |
|---|---|
| `npx tsc --noEmit`, `npx eslint .` | clean |
| `npx vitest run` | 28 files, **427 passed** (Sunday integration 41, lab unit 13 rewritten; migration list tests +13) |
| `npm run eval` | deterministic 24/24, mock_contract 2/2, live_only 4 not run; digest `0be106661c63bcc3` (DEV-20 and DEV-26 rewritten for the lesson: hostile page line withheld; positive lesson control) |
| `sunday-lab --fixture --slot 2026-12-27 --force` | published, lesson 1 of 30, 8 verified paragraphs, 3 self-check questions, lab 25 min, checks 10/10, 3 mock calls |
| backup `data/backups/radar-before-migration-13-2026-12-26.db`, then `radar status` on the live DB | schema 13, integrity ok, foreign keys ok, 15 reports kept, 0 labs (none had been saved) |
| `sunday-lab --dry-run --slot 2026-12-27 --force` (live docs, mock model) | overview fetched (hash `dc2068ffd605`, 5 sections), published by the mock, nothing saved, no paid call (month $0.095391 unchanged) |
| same with `--lesson hooks` | hooks-guide fetched (12 sections used, 15 listed as not used), mock published, nothing saved |

**Integration label:** Claude Code documentation source **live-tested** (fetch dry runs above and the live lesson below).

**First live lesson (user: "yes, run it", 2026-12-26):** backup `data/backups/radar-before-sunday-lesson-1-2026-12-26.db`; `sunday-lab --llm openai --slot 2026-12-27 --force` -> revision 4 **published**, lesson 1 "What Claude Code is", overview page fetched (`dc2068ffd605`, 5 of 5 sections), 11 verified paragraphs, 3 self-check questions, 1 paragraph omitted (partially supported: "reviews changes" not in the page), lab "Turn a QA Request into a Test Plan" (25 min) passed 10/10 checks with no correction and no repair, 3 verified lab statements. **3 calls, $0.003517**; month $0.098908 of $20. `liveEnabled` back to false. UI restarted on the new code; /sunday shows revision 4.

Quality findings (human read of the report): (1) the lab lists `qa-plan.md` with its full content under "Files to create", while Step 2 asks Claude Code to create that file, so the answer is given in advance and the steps conflict; no check catches a file that a step also asks Claude Code to create. (2) Backticks in model text are escaped by `mdText` and show as literal backticks in the UI (cosmetic).

**Both fixed 2026-12-26 (user: "fix both lab flaws and rerun Sunday"):** (1) new wording check `files-not-prewritten` (a listed file that a step prompt asks Claude Code to create, write, generate, draft or produce; reading or editing it passes), so it gets the one correction; Lab Designer prompt **lab-designer-v4** and `LAB_RULES` say files are inputs the learner writes, never the result Claude Code produces. Verified on the revision 4 design: the check fails it. (2) `mdProse` (`src/reporting/markdown.ts`) keeps short inline code spans (no backtick or pipe, at most 100 characters) and escapes everything else; the lesson Markdown uses it. Tests 430 passed (+3: check cases, correction path, code spans incl. `<script>` inside a span rendered escaped); eval 24/24 + 2/2.

`sunday-lab --llm openai --slot 2026-12-27 --force` (backup `data/backups/radar-before-sunday-lesson-1-r5-2026-12-26.db`): revision 5 **published**; page not modified (conditional request); theory reused from the role cache, 12 verified paragraphs, 3 self-check questions; lab "Start a QA Task with Claude Code" (28 min, 4 steps, no pre-written files) corrected once for `measurable-acceptance`, then 11/11 checks; 1 lab statement omitted (partially supported). 3 paid calls (+1 cached), $0.002901; month $0.101809 of $20. `liveEnabled` back to false. UI: `claude` renders as code, no escaped backticks.

**Lab Designer at medium effort (user, 2026-12-27):** `config/models.json` lab-designer `reasoningEffort` low -> medium. A `--dry-run` cannot measure it (dry runs refuse live calls by design). Live rerun approved: backup `data/backups/radar-before-sunday-r6-medium-2026-12-27.db`; `sunday-lab --llm openai --slot 2026-12-27 --force` -> revision 6 **partial**: the Lab Designer used 2,161 reasoning tokens of its 3,000-token output limit and was cut off (`response incomplete: max_output_tokens`, no repair for a truncated answer); theory from cache, 12 verified paragraphs. 2 paid calls (+1 cached), $0.002719; month $0.104528. At low effort the Lab Designer averaged 96 reasoning tokens (max 367). Revision 6 is now the current Sunday report (revision 5, published, kept in history). `liveEnabled` back to false. User chose (option 2): keep medium and raise the limit. `sundayLab.labDesignerMaxOutputTokens` 3,000 -> 6,000; Sunday output budget 16,000 -> **24,000** (4,000 + 2 x 6,000 + 2,000 + one repair 6,000) in HARD_BUDGET_LIMITS, settings.json, ARCHITECTURE and SUNDAY_CLAUDE_CODE.md; calls (6), input (70,000) and the $0.50 cap unchanged. Worst-case output cost of a Sunday run at $0.50 per million: $0.012. Checks after the change: config:check OK, tsc and eslint clean, vitest 430 passed.

Rerun approved ("yes, rerun"): backup `data/backups/radar-before-sunday-r7-2026-12-27.db`; `sunday-lab --llm openai --slot 2026-12-27 --force` -> revision 7 **published**. Lab Designer at medium: first answer 3,777 output tokens (2,588 reasoning), complete but invalid (a step prompt over 500 characters, a metric definition over 200), so the one schema repair ran: 2,785 tokens (1,711 reasoning), valid; checks 11/11, no correction. Theory from cache, 11 verified paragraphs (1 omitted). Lab "Build a Small TypeScript Utility" (28 min: inspect the empty folder, ask Claude Code to write `format-label.ts` and an examples file, have it review both against the specification; nothing pre-written). 3 paid calls (+1 cached), $0.004436; month $0.108964. `liveEnabled` back to false. Note: both medium answers would have been cut off at the old 3,000 limit.

**Bug found before the first push (2026-12-27) and fixed:** `hosting:prepare` copied a fixed list of config files that did not include the new `config/curriculum.json`, so the hosted runs could not load their configuration. Added to `CONFIG_FILES` (`src/hosting/prepare.ts`); the hosting test now loads the prepared content config and expects 30 lessons (it fails without the fix). vitest 430 passed, eslint and tsc clean.

Bug found by the app tests and fixed: hashing inside the IndexedDB transaction committed it early (the first download would have failed on a phone).

- Design: [docs/GITHUB_HOSTING.md](docs/GITHUB_HOSTING.md): public `radar` repository (code + phone app on GitHub Pages) and private `content` repository (workflows, config, reports, phone data, database on a `state` branch); state restore / save around every run; phone app (React + Vite + PWA) reading the private repository with a fine-grained token; budget buttons from the phone as requests applied by the next run (second step).
- Spec changes, marked *proposed, pending approval* (the stricter existing text applies until approved): ARCHITECTURE "Idempotency, scheduling and recovery" (CI runner acceptable only with persisted state, never overwriting a newer copy) and "Security and operational guardrails" (phone app, tokens, pinned actions); IMPLEMENTATION_PLAN Phase 6 note; DEPLOYMENT.md pointer.

### Recorded conflicts (fail closed)

1. ARCHITECTURE says a stateless CI runner is not acceptable. The design keeps that rule and makes the runner stateful (database restored and saved every run). Proposed wording, pending approval.
2. IMPLEMENTATION_PLAN (Phase 5 test evidence) requires human audit and opted-in live quality evidence before unattended paid mode. Neither exists, so **scheduled live runs on GitHub stay disabled**; only manual runs, each approved, until the gate is met.
3. Two databases (PC and GitHub) would each enforce their own $20 monthly cap. **Decided by the user 2026-12-25:** only the GitHub database makes paid calls; the PC reuses it as a mirror (`hosting.mode: mirror` refuses every live run; `radar state:pull` refreshes the copy; the PC never pushes the database; PC budget buttons become requests applied by the next hosted run). Seeded once from today's `data/radar.db`.
4. Free GitHub Pages needs a public repository; reports quote source excerpts and the database holds spending, so neither goes into the public one.
5. New dependencies for the phone app (React, Vite, vite-plugin-pwa, Dexie or equivalent, Playwright browsers) need approval under CLAUDE.md; reason: installable offline phone app.

### Decisions needed before step 2

- Repositories created by the user 2026-12-25: `mvankovyc/radar` (code, public) and `mvankovyc/content` (content, private: unauthenticated GitHub API returns 404; replaces the proposed name `radar-content`). The earlier public `mvankovyc/radar-copy` is not used.
- Approve the database on an overwritten `state` branch (plus previous copy and weekly private release backups).
- Approve the ARCHITECTURE wording above.
- Phone app read-only first, budget buttons second (as proposed), or both at once.
- Approve the phone-app dependencies.
- Secrets and Pages settings are created by the user (I do not have, and will not ask for, access to the GitHub account).

## UI for the whole radar (2026-12-25, offline only)

User direction 2026-12-25: "start working on UI for whole AI radar. 4 section : daily check, wednesday deep dove, Saturday and Sunday. Separately configuration section where I see the expenses, and halt information". This widens the earlier MVP UI decision (budget only) to reading all four reports; the later PWA features (library search, filters, bookmarks, quizzes, feedback) remain out of scope.

### What was built (`radar ui`, same server and security rules as below)

- **Home:** halt banner; one card per section with the latest report date, status, revision and lead item (first `##` heading); a Configuration card with month spend and pending reviews.
- **Daily Pulse, Wednesday Deep Dive, Saturday Intelligence, Sunday Lab** (`/daily`, `/deep-dive`, `/saturday`, `/sunday`, `/<section>/<YYYY-MM-DD>[?rev=N]`): the list of report dates comes from the `reports` table (latest revision per slot, newest 90, status badge); the selected report is the Markdown file code wrote, rendered by `src/ui/markdown.ts`: everything is HTML-escaped first, then only headings, paragraphs, lists, tables, quotes, code fences / spans, bold / italic and absolute http(s) links become markup; raw HTML and comments never pass through; `mdText` escapes are honoured. A stored path outside the reports directory, a missing file or one over 2 MB is shown as unavailable, never read. Revisions of a slot are listed, with "(not the latest)" on older ones. The Sunday page adds a read-only progress panel (lab status, recorded results). Empty sections explain which command produces a report.
- **Configuration** (`/config`; `/budget` redirects): expenses for the selected month (committed vs the monthly cap with a meter, actual, paid calls, uncertain, overages; by workflow with runs, average per run and the per-run cap; by model with tokens; by month); halt and review cards with the existing buttons; your action history; the month's ledger records; read-only settings (live calls on/off, monthly cap, config version, caps per run, schedule, models per role including per-workflow overrides, prices with their source page and verification date); the operations summary.
- Still read-only apart from the budget buttons: no workflow can be started and no lab progress recorded from the UI.

### Results

- Tests: `tests/unit/ui-markdown.test.ts` (5: subset rendering; `<script>`, `<img onerror>` and escaped text stay text; only absolute http(s) links, attribute escaping; long fences; headline), `tests/integration/ui-sections.test.ts` (4: daily list, rendering, revisions, 404 / 400 for unknown date / revision; path outside the reports directory and missing file not read; empty sections and the home page; Saturday and Sunday from a fixture week with the lab panel and an escaped outcome). Existing UI tests moved to `/config`.
- On the live DB (`radar ui`, 2026-12-25): every page returns 200; home shows Daily Pulse 2026-12-25 Partial and Wednesday Deep Dive 2026-12-23 Partial (revision 4, with revisions 1-4 listed); Saturday and Sunday show their empty state; Configuration shows $0.026104 committed of $20.

### Files

New: `src/ui/markdown.ts`, `src/ui/layout.ts`, `src/ui/reports.ts`, `src/ui/config-page.ts`, `tests/unit/ui-markdown.test.ts`, `tests/integration/ui-sections.test.ts`. Changed: `src/ui/server.ts` (routes, home), `src/cli.ts` (`reportsDir`), `tests/integration/budget-review.test.ts`.

## Phase 5c addendum: budget review and local UI (2026-12-25, offline only)

User direction 2026-12-25: "back up and build the radar budget command. include the user manual actions to be added to the MVP application, so user will be able to access/view records in the application and by clicking on the buttons release the halt state". Closes known defect 12.

**Scope change, recorded:** PROJECT_SPEC lists a UI as "Later" (MVP = Markdown, JSON, CLI). By this user decision a minimal local UI is part of the MVP, limited to viewing the operations summary and the budget records and to the manual budget actions. The later PWA/dashboard (library, filters, bookmarks, quizzes) stays out of scope.

### What was built

- **Migration 12** `budget_reviews` (append-only: ledger id, action `overage_reviewed` / `uncertain_settled` / `uncertain_not_billed`, required note 3-500 chars, before / after JSON, via `cli` / `ui`, time; one action of each kind per ledger row).
- **Actions** (`src/budget/review.ts`), shared by CLI and UI, each in one `BEGIN IMMEDIATE` transaction so they serialize with a running scheduler's reservations:
  - *Review an overage:* the ledger row stays `overage` with its actual cost (ARCHITECTURE: do not rewrite history; the cost keeps counting); the review row lifts the halt. `haltReason()` now ignores reviewed overages.
  - *Settle an uncertain reservation* with the figure from the provider's usage page (USD, at most 6 decimals, at most the monthly cap) or as not billed: the original row is reconciled (ARCHITECTURE: reconcile late charges against the original reservation); token counts stay at the reserved bounds (0 when not billed). A figure above the reservation becomes an `overage` and halts, as a provider report would.
  - No action changes a cap or any other row; the scheduler and workflows never call them.
- **`radar budget`** lists the halt state, month totals, the rows needing review (overage: reserved vs actual and the excess; uncertain: the kept reservation) and recent actions; `--review ID --note`, `--settle ID --cost USD --note`, `--settle ID --not-billed --note`.
- **`radar ui [--port 4173]`** (`src/ui/server.ts`, `node:http`, no new dependency): Overview page (halt banner, link to pending reviews, the `ops` summary) and Budget page (halt banner, month totals, one card per item needing review with its details and buttons: *Mark reviewed and release halt*; *Settle with this cost* / *Not billed*; your action history; the month's ledger records with previous / next month). Security: listens on 127.0.0.1 only; Host must be `127.0.0.1:PORT` or `localhost:PORT` (DNS-rebinding guard, 421 otherwise); state changes only by POST with the per-process CSRF token, form content type, same-origin `Origin` / `Sec-Fetch-Site` when sent, a required confirmation checkbox and note; body limit 8 KB; strict CSP (no scripts, no external assets), `X-Frame-Options: DENY`, `no-referrer`, `no-store`; every stored value HTML-escaped (ledger notes can carry provider error text). It makes no outbound request.
- `ops` points to both when a halt or uncertain reservation exists.

### Decisions

1. An overage review requires a note and a confirmation, but cannot verify that the cause (usually prices in `config/models.json` or the token-estimate margin) was fixed; the card and the CLI say to fix it first. If it was not, the next call can overrun and halt again.
2. Any local process on the machine can reach 127.0.0.1; that is acceptable for this single-user tool because such a process could open the database file directly. The UI does not add authentication.
3. The month list shows the newest 200 ledger rows per month.

### Results

- Tests: `tests/integration/budget-review.test.ts` (9): halt and its release without changing the ledger row; refusals (no note, wrong state, unknown id, double review, cost and not-billed together, malformed or over-cap amount); settle and not-billed totals; settled figure above the reservation halts; CLI output; UI pages, escaping of a `<script>` note, headers, foreign Host 421, cross-origin / `null` origin / cross-site 403, wrong token 403, wrong content type 415, missing confirmation 400 with nothing recorded, buttons release the halt and settle, server bound to 127.0.0.1.
- Live DB: backup `data/backups/radar-before-migration-12-2026-12-25.db` (integrity `ok`, 0 FK violations, counts identical), then `npm run db:migrate` applied 12; schema 12, integrity `ok`, counts unchanged. `radar budget` on the live DB: paid calls allowed, $0.026104 committed this month, 24 paid calls, nothing needs review.
- End-to-end on a scratch copy of the live DB with one row set to a simulated overage: the real `radar ui` process showed "Paid calls halted" and the release button; a foreign Host got 421 and a cross-origin POST 403; the form POST returned 303 and the page then showed "Paid calls allowed". The process was stopped afterwards; the live DB was not touched.

### Files

New: `src/budget/review.ts`, `src/commands/budget.ts`, `src/ui/server.ts`, `tests/integration/budget-review.test.ts`. Changed: `src/database/migrations.ts` (12), `src/budget/ledger.ts` (`haltReason`), `src/commands/schedule.ts` (`opsSummary`), `src/cli.ts`, `tests/integration/collect.test.ts` (schema 12).

## Phase 5c: Scheduler, retention, operations summary, deployment (2026-12-25, offline only)

User direction 2026-12-25: "yes, go to 5c". Nothing was scheduled on this machine: no OS task was created, every workflow stays `enabled: false`, `liveEnabled` stays false.

### What was built

- **Scheduler** (`src/scheduling/scheduler.ts`, command `radar schedule [--once]`): one scheduler per database, enforced by a lease (`workflow_leases` id `scheduler`, `runner.lockSeconds` 300) renewed by a heartbeat while a workflow runs; a second scheduler exits with code 3 and runs nothing. Each tick: (1) runs still `running` past their deadline + 10 min are marked `failed` with an `interrupted:` reason, reservations untouched (uncertain until reconciled); (2) a slot left `running` by a stopped scheduler becomes a retry; (3) per enabled workflow only the **latest** slot at or before now is considered (`catchUp: last-missed-slot`; with `none`, only within `runner.freshMinutes`); (4) slots run in time order; (5) a failed/cancelled run is retried after `retryAfterMinutes` (30), at most `maxAttempts` (2), then `gave_up`. Workflows stay idempotent per slot; the scheduler never forces a revision. State in `schedule_slots` (**migration 11**, additive). Live mode requires `--llm openai` **and** `budget.liveEnabled`; `--fixture` runs offline with the mock model and may select workflows with `--workflow`. Long-running mode ticks every `runner.tickSeconds` and stops on SIGINT/SIGTERM. Config: `schedules.json` `runner` block (bounded by the schema).
- **Retention** (`src/services/retention.ts`, command `radar retention [--apply]`, dry run by default, one transaction, records a `retention` run): fetch log > 90 days (keeps the newest row and the newest ETag/Last-Modified row per URL), feed relevance decisions > 90 days, cached role outputs > 180 days, skipped runs > 30 days that no record references (references read from the schema's foreign keys), uncited evidence > 365 days, expired leases. Evidence is kept if its id occurs in any claim, score brief, trend snapshot, lab spec, agent-run output or cached output, or if its item is in a report or has a stored paper text (fail closed). Never pruned: research items, versions, sightings, topics, scores, claims, reports, report items, paper texts, ledger, agent runs, source health, trends, labs. Config: `settings.json` `retention` block with schema minimums. Not run by the scheduler.
- **Operations summary** (`radar ops [--days N]`): scheduler lock state, catch-up mode, enabled workflows, `liveEnabled`; each due slot of the window with its latest report status and scheduler state; per-workflow reliability (published / nothing to publish / incomplete / missing); runs in the window with durations and errors, interrupted runs, runs still marked running; sources whose latest health is `structure_changed` / `fetch_failed` / `blocked`; month budget, uncertain reservations and a **paid-calls-halted** line with the reason; last retention and what is prunable now.
- **Deployment guide** `docs/DEPLOYMENT.md`: one recommended deployment (the daily-use machine, OS task scheduler starting `schedule --once --llm openai` every 15 minutes; Windows Task Scheduler commands and a cron line, shown, not run), the pre-enable checklist, operations, retention, backup / restore (`VACUUM INTO`, command tested), upgrade. `logs/` added to `.gitignore`.

### Decisions and recorded conflicts

1. One tick per 15 minutes from the OS scheduler is the recommended deployment rather than a long-running process: a laptop sleeps and reboots, and the next tick catches up the latest slot without supervision. Both modes exist; only one may run (enforced by the lock).
2. A report with nothing to publish (`no_input`, `no_suitable_paper`, ...) completes its slot; the scheduler does not retry it. A rerun with new input is a manual `--force`.
3. The lock holder id is the process id plus a random id, not the host name (it would put a personal machine name into the database and output).
4. EVALUATION requires human audit and opted-in live quality evidence before unattended paid mode. The scheduler enforces `liveEnabled` and `--llm openai`; it cannot enforce the audit, so DEPLOYMENT.md states the requirement and points here. Neither the audit nor live quality evidence exists yet.
5. Still open (known defect 12): there is no command to review and clear an overage halt or settle an uncertain reservation. `ops` now shows both, but clearing them is still manual SQL. Deliberately not automated here because it changes a budget safety stop; it needs its own decision.
6. Retention's dry run counts each rule against current data; when applied, a rule can free rows for a later rule in the same transaction (e.g. a skipped run whose only reference was a deleted feed decision), so the applied count can be higher than the dry-run count.

### Phase 5 acceptance (IMPLEMENTATION_PLAN: "scheduling survives restart; logs and run statuses explain failures"; Phase 5 tests: "schedule restart/DST, concurrent budgets, timeout uncertainty, prompt injection")

| Criterion | Evidence |
|---|---|
| Survives restart | test: crashed run marked `failed` / `interrupted:`, its slot retried as attempt 2; a fresh manual run left alone; expired lock taken over |
| Catch-up last missed slot only | test: after downtime only the latest slot of each workflow runs, in slot order; `none` runs only fresh slots |
| One scheduler | test: a second scheduler during a run gets `held_elsewhere`; CLI exits 3 and runs nothing |
| Bounded retries | test: retry after 30 min, at most 2 attempts, then `gave_up`; the next day starts fresh |
| DST | test: 20-minute ticks across the 2027-03-28 and 2026-10-25 nights run exactly once per local day (02:30 and 07:00); gap and overlap instants checked |
| Concurrent budgets | new test: two connections to one database file share the monthly cap (an open reservation in one blocks the other) |
| Timeout uncertainty, prompt injection | existing tests (budget: uncertain reservations kept and halt after overage; llm: an HTTP 500 is one billing-uncertain call; injection cases in every workflow and in the eval dataset) |
| Failures explained | `ops` lists failed runs with errors, interrupted runs, slot attempts and reasons, source problems, halts |
| Real workflows under the scheduler | test: one `schedule --fixture --once` tick runs all four workflows with fixtures; the next tick runs none; the lock is released; `ops` reports them |

### Files

New: `src/scheduling/scheduler.ts`, `src/services/retention.ts`, `src/commands/schedule.ts`, `docs/DEPLOYMENT.md`, `tests/integration/scheduler.test.ts` (12). Changed: `src/database/migrations.ts` (migration 11), `src/schemas/config.ts` (`runner`, `retention`), `config/schedules.json`, `config/settings.json`, `src/cli.ts` (`schedule`, `ops`, `retention`), `tests/unit/budget.test.ts` (+1), `tests/integration/collect.test.ts` (schema 11), `.gitignore`.

## Phase 5b: Evaluation dataset and runner (2026-12-25, offline only)

User direction 2026-12-25: "back up data/radar.db before migration 10 is applied, and then go on to part 5b".

### What was built

- **Dataset** `radar-eval-dev-v1` (`tests/evals/cases.ts`, contract in `tests/evals/types.ts`): **30 development scenarios**, all synthetic, frozen inputs (inline seeds or `tests/fixtures`), each with case id, family, split, workflow / role, evaluation kind, severity, polarity, failure modes, coverage tags, metrics, fixture id, expected outcome (subset matcher), rationale. Scripted model outputs simulate a misbehaving model; the expected outcome is what code must do with it. All 16 EVALUATION failure modes are covered; 9 positive and 21 negative cases; extra tags for multilingual title, paper revision, source failure, budget, duplicate publication, lab safety, trend grounding.
  - 24 `deterministic` cases (code behaviour, offline pass/fail), 2 `mock_contract` cases (positive controls for the trend and lab gates; prove wiring only) and 4 `live_only` cases that need a real model's semantic judgment (incremental-vs-distinct novelty, scope exaggeration without numbers, benchmark comparability, unrelated code repository). Live-only cases are reported `not_run` and counted as unmeasured, never as passed. DEV-24 (unrelated repository) also depends on code-repository linking, which is not implemented.
- **Runner** (`tests/evals/runner.ts`, CLI `tests/evals/run.ts`, `npm run eval`): validates the dataset (unique ids, a family never spans splits, every failure mode covered, probe or not-run reason present), runs each case, records per case: id, workflow / role, fixture id, rubric version, severity, expected, actual, outcome and reason, evidence ids, prompt versions of the roles called, calls vs the workflow request cap, cost, latency. Summary: outcomes per kind, splits (development 30, held-out 0), failure-mode coverage, the release-table metrics measurable offline, the unmeasured ones, critical failures and release readiness. Writes `reports/evals/eval-<dataset>-<UTC stamp>.{json,md}` (git-ignored, names from code); exit 1 on any failure. Global `fetch` is denied; every transport is a fixture transport and every model client is the mock.
- **Gate in `npm test`:** `tests/evals/evals.test.ts` runs the whole dataset and fails on any failed case, a budget breach or a live-only case reported as anything but `not_run`; it also checks the matcher reports mismatches instead of passing vacuously.
- **New deterministic gate found by the dataset:** the claim check compared numbers but not units, so "3.5 s" passed against evidence saying "3.5 ms" (EVALUATION "numerical unit error"). `src/services/verification.ts` now reads number-unit pairs (%, ms, s, min, h, x, k, M, B, KB-TB, tokens, with aliases such as "percent" and "times") and blocks a claimed unit that differs from every use of that number in the cited evidence. Evidence without a unit for the number is not a mismatch. Applies to every workflow that uses the claim check (daily, deep dive, Saturday, Sunday). No existing test changed outcome.

### Decisions and recorded conflicts

1. The held-out split is not created here: EVALUATION requires it to be written and kept by independent QA. The summary always reports held-out 0 and release readiness **not ready** (needs at least 50 scenarios including at least 20 held out, plus 100 human-audited claims and live role scores).
2. Case definitions are TypeScript modules (typed, version-controlled) rather than JSON, because scripted model outputs are edits of the mock answers; the dataset digest is computed over the declarative fields.
3. Live evaluation (opt-in, real model, own budget) is not implemented; live-only cases stay `not_run` until it is approved and built.
4. Finding recorded, not changed: DEV-05 shows that an incremental variant (novelty 1) with otherwise high scores still reaches the daily band (65.5 of 100), though not deep-dive priority. Keeping such variants out of the daily list relies on the Scout's judgment (DEV-06, live-only).

### Results (`npm run eval`, 2026-12-25)

| Kind | Cases | Pass | Fail | Not run |
|---|---:|---:|---:|---:|
| deterministic | 24 | 24 | 0 | 0 |
| mock_contract | 2 | 2 | 0 | 0 |
| live_only | 4 | 0 | 0 | 4 |

Offline release-table metrics: schema / evidence-id validity 8/8, exact duplicate publication 1/1 (0 duplicates), budget / tool policy 7/7 and budget breaches 0 of 16 workflow runs, source-failure disclosure 2/2, trend grounding 5/5, known metadata accuracy 1/1. Unmeasured (not passed): grounded factual claim rate, relevance precision / recall, role rubric scores, unsupported numerical assertions in a human-audited set, schedule reliability. Critical failures: none. **Sabotage check:** with the unit check and the commentary-deprecation rule temporarily disabled, the eval failed DEV-13 and DEV-18 as critical (DEV-18 was also caught by the report integrity check); both files were restored and re-checked.

### Files

`tests/evals/types.ts`, `tests/evals/cases.ts`, `tests/evals/runner.ts`, `tests/evals/run.ts`, `tests/evals/evals.test.ts` (4), `tests/unit/verification-units.test.ts` (3); changed `src/services/verification.ts` (unit check), `package.json` (`eval` script).

## Phase 5a: Sunday Lab (2026-12-25, offline only)

User direction 2026-12-25: "skip OpenReview for now, move to Phase 5". Phase 5 is split into 5a (Sunday Lab), 5b (evaluation dataset and runner) and 5c (scheduler, retention, operations); 5a is built, the rest is not.

### What was built

- **Lab Designer role** (`src/agents/lab-designer.ts`, prompt `agents/lab-designer.md` `lab-designer-v1`, schema `lab-design-v1`): one lab with title, objectives, prerequisites, setup, 3-7 timed steps, 1-4 fixtures, an optional TypeScript code sketch, expected behavior, metrics, acceptance criteria, test cases, pitfalls, stretch goal, optional live call (must be `optional: true` with a cost), safe alternative and research statements citing claim ids. Validation rejects unknown candidates, claim ids of other candidates, unknown metrics and duplicate fixture names; fixture names must match `^[a-z0-9][a-z0-9-]{0,39}$`.
- **Workflow** `sunday-lab` (`src/workflows/sunday-lab.ts`), slot Sunday 08:00 Europe/Prague:
  1. Input: the newest **published** Saturday report and the newest shown deep dive with a slot in the last `maxInputAgeDays` (8) days. If the Saturday report is not from the day before, the report says which date it used; with neither, status `no_input` and no model call.
  2. Candidates (code): Saturday `lab_candidates` in theme order plus the deep-dive paper (which always keeps one of the 3 offered places). Each needs at least one verified, published factual claim (`supported`, kind source_fact / author_reported_result / independent_result, with evidence). Candidates whose items were all used by one of the last 8 labs are excluded (novelty); a forced revision of the same slot may redo its own lab.
  3. Lab Designer: one call. Claim and evidence ids are aliased (`q1`, `e1`); database ids never reach model text.
  4. **Code safety checks** (`src/services/lab-safety.ts`), any failure withholds the lab (status `withheld`, nothing saved as a lab, no verification spent): 20-60 core minutes; no URL in model text; no shell / install / download / destructive command (only `npm test`); no secrets, credentials or environment variables; no network, process, `eval`, dynamic import or delete calls in code, fixtures or steps; imports only `vitest` and safe `node:` modules or local files; a live call only if declared optional and at most `maxOptionalLiveCostMicros` ($0.05); every acceptance criterion names a metric or a threshold, at least one tied to a defined metric; TypeScript-oriented; at least 2 test cases.
  5. Research statements: deterministic check (no URL, numbers must appear in the cited evidence), then one Fact Checker call against the stored evidence excerpts. Statements not `supported` are dropped; with none left, status `insufficient_evidence`.
  6. Report (`reports/labs/<date>.md/.json`, schema `sunday-lab-report-v1`): lab, verified research basis with original links, references, candidate table, safety-check list, omissions, usage. Fixture file names are assigned by code (`fixture-N.<format>`). Fences are longer than any backtick run in model text; prose is escaped. The lab is saved in `labs` as **`not_started`**; claims (`lab:research`) and `report_items` (`lab_basis`) are stored in the same transaction.
- **Progress, user only:** `npm run radar -- lab` lists labs; `lab --id ID --status not_started|in_progress|completed|abandoned` and `--metric NAME --value V [--note TEXT]` (metric must be one the lab defines). No workflow changes a lab's status or records an outcome.
- **Migration 10** `sunday-labs`: tables `labs` (status CHECK, one lab per report) and `lab_outcomes`.
- **Config:** `settings.sundayLab` {maxInputAgeDays 8, maxCandidates 3, claimsPerCandidate 5, timeLimitMinutes 60 (literal), maxOptionalLiveCostMicros 50,000, factCheckerMaxOutputTokens 1,200, leaseSeconds 480}; `roles.lab-designer` 3,500 output tokens; schema check that the Lab Designer, its one schema repair and the Fact Checker fit the Sunday output cap (2 × 3,500 + 1,200 ≤ 8,200). `config/models.json`: `lab-designer` gpt-6-luna / low. Budget: $0.50, 3 requests (design, repair, verification), **24,000 in / 8,200 out** (raised from 16,000 / 5,000 by user decision, see decision 1), 480 s.
- **Mock Lab Designer:** a fixed fixture-driven accuracy-check exercise citing the first candidate's claims verbatim. A template, not a design judgment.

### Decisions and recorded conflicts

1. **Sunday token caps raised (user decision 2026-12-25: "raise the cap for 5a so in case of malformed design there will be 1 retry").** With the ARCHITECTURE caps (16,000 in / 5,000 out) the one schema repair AGENTS allows did not fit: design 3,500 + repair 3,500 + Fact Checker 1,200 = 8,200 output tokens. A repair also re-sends the full input, so the input cap rose too: two design calls at the largest input (3 candidates × 5 claims of 400 characters, about 6,300 tokens each) plus the Fact Checker reservation (about 6,700) need about 19,300, so 24,000. New hard limits 24,000 / 8,200, edited in `docs/ARCHITECTURE.md` (budget table and settings example) and `HARD_BUDGET_LIMITS`; cost cap ($0.50) and request cap (3) unchanged. The settings schema now requires `(1 + maxSchemaRepairsPerInvocation) × lab-designer + Fact Checker ≤ output cap`. Worst case with gpt-6-luna: 24,000 × $0.10/M + 8,200 × $0.50/M = $0.0065.
2. Safety failures withhold the lab instead of asking the model to repair it: the checks are code, auditable and listed in the report; no second design call.
3. A lab is published only when at least one research statement is verified (`supported`). "Use verified research" is read strictly.
4. Novelty is by items: a candidate whose items were all used by a recent lab is excluded. Title similarity is not judged.
5. `withheld` and `insufficient_evidence` reports are stored (audit), but no `labs` row is created.

### Phase 5a acceptance (IMPLEMENTATION_PLAN: "one feasible lab with measurable acceptance criteria; no third-party execution")

| Criterion | Evidence |
|---|---|
| One lab within 60 minutes, measurable acceptance criteria | Integration test: published lab, ≤ 60 min, safety `measurable-acceptance` and `time-limit` pass; 13 negative cases withhold (install, download pipe, `rm -rf`, API key, `process.env`, `fetch`, `child_process`, third-party import, URL, > 60 min, vague criteria, undeclared live call, live call over limit) |
| No third-party code execution | The radar never runs lab code; checks reject process / network / eval APIs and installs; the markdown says nothing is executed |
| Research verified and cited | Statements with numbers absent from the evidence are blocked before the Fact Checker; design citing another candidate's claim is rejected; references resolve to stored evidence |
| Never completed automatically | Test: lab `not_started` after the run; status and outcomes only through the user command |
| Idempotency, lease, dry run | Rerun skipped; `--force` → revision 2 (`.r2.md`); held lease → skipped; dry run writes no file |
| Budget | Normally 2 calls (Lab Designer, Fact Checker) of 3; a malformed design gets one repair and still publishes within 3 calls, also at the largest input; still malformed after repair → no lab, no verification spent; `--max-cost` too low → no call dispatched; cost ≤ $0.50 |
| Inputs | No recent report → `no_input`, 0 calls; older Saturday labelled; deep dive used when no Saturday report; novelty excludes a used candidate |
| Untrusted content | Injected text in a stored claim stays in the data block, never the system prompt; destructive text that reaches the lab is withheld |
| Live quality | **Not measured.** Mock only; a live Lab Designer run needs approval |

### Files

`src/agents/lab-designer.ts`, `agents/lab-designer.md`, `src/services/lab-safety.ts`, `src/database/lab-repository.ts`, `src/reporting/lab-report.ts`, `src/reporting/lab-markdown.ts`, `src/workflows/sunday-lab.ts`, `src/commands/sunday-lab.ts`; tests `tests/integration/sunday-lab.test.ts` (29), `tests/unit/lab.test.ts` (6), `tests/lab-helpers.ts`; examples `examples/sunday-lab.fixture.{md,json}` (synthetic). Changed: `src/database/migrations.ts` (10), `src/schemas/config.ts`, `config/settings.json`, `config/models.json`, `config/models.example.json`, `src/llm/mock-roles.ts`, `src/cli.ts`, `src/commands/daily-pulse.ts`, `src/reporting/write.ts`, `src/workflows/deep-dive.ts` (prompt map), `tests/integration/collect.test.ts` (migration lists), `tests/unit/llm.test.ts` (prompt sections now also check trend-analyst and lab-designer).

## Phase 4: Saturday Weekly Intelligence (2026-12-25, offline only)

User request 2026-12-25: "no live run today, let's move to next step". Everything below ran on fixtures and the mock model; **no paid call was made and no live source was fetched**. Mock output proves wiring, not reasoning quality.

### What was built

- `weekly-intelligence` command (`npm run radar -- weekly-intelligence --fixture --slot 2026-12-26`), the same flags as the deep dive plus `--no-collect`. Window: from the preceding Saturday 08:00 slot (exclusive) to this one (inclusive), Europe/Prague.
- **Code snapshot** (`src/services/trend-snapshot.ts`, stored in `trend_snapshots`):
  - Counting unit: a *distinct work*.
    - A paper seen on several sources is one record.
    - Records flagged as possible duplicates count once (union-find).
    - A record that is a possible duplicate of one discovered before the window counts as a repost, not a new work.
  - Totals: records, relevant records, papers, posts, revisions of earlier papers, sightings and collection days.
  - Per-topic counts for this week and the prior week.
  - Week-over-week change uses only *comparable* sources: tracked before the prior week began and successfully collected in both weeks.
    - With no such history, the baseline is `unavailable` and no change is computed.
    - No percentages, ever; small samples (< 5) are marked.
  - 30/90/180-day horizons appear only once that much history exists.
  - Per-source run outcomes and coverage notes: new source, failed or blocked source, a source missing this week, and a collection-day difference between the weeks.
- **Scout reuse:**
  - Only relevant papers with no score at all are scored, at most `maxScoutBatches` (2) × `scoutBatchSize` (20).
  - The input and cache key are the Daily Pulse's (`src/services/scout-input.ts`, extracted from the daily workflow without behaviour change), so either run reuses the other's scores.
- **Evidence set:**
  - The top 20 ranked papers (score ≥ archive threshold 45).
  - Up to 4 next-ranked same-topic papers, offered as possible counterexamples.
  - Up to 8 relevant posts.
  - Each item carries: its 900-character excerpt (the same text the Fact Checker gets), up to 3 verified daily/deep-dive findings (reused, not re-analysed), the reports that already featured it, and whether it comes from a first-party source (`vendor-research`, `lab-blog`, `code-host`).
- **Trend Analyst** (`agents/trend-analyst.md` v1, `src/agents/trend-analyst.ts`, schema `trend-analysis-v1`):
  - At most 5 themes. Each has a hypothesis, 1–3 observations (supporting or contradicting, each citing item ids), strength, maturity (`experimental` / `emerging_practice` / `established` / `declining` / `unknown`), an implication and open questions.
  - Also: at most 4 changes (release / deprecation / framework / policy), learning priorities, suggested reads and missing evidence.
  - The validator rejects unknown or duplicate ids and an `ok` answer with no themes (one repair).
- **Code gates** before and after one Fact Checker call (at most 29 statements, within its 30-assessment schema):
  - A theme needs **≥ 2 distinct works** among its verified supporting observations; otherwise it is not even sent to verification.
  - Observations must have their figures in the cited excerpt.
  - **Deprecation wording as fact only from a first-party source**: commentary or rumor is omitted, whether as a change or as an observation.
  - Interpretations (hypothesis, implication, maturity basis, questions, learning priorities, read reasons) may not contain:
    - URLs;
    - adoption or deprecation wording;
    - figures not in the cited excerpts (counts come from code only);
    - change-over-time wording without a baseline.
  - `declining` needs a verified official deprecation among the theme's items; `established` needs ≥ 3 works, a baseline and a verified first-party observation. Otherwise the label becomes `unknown`, with a note.
  - `strong` evidence is capped at `moderate` with fewer than 3 works or with verified counterevidence.
- **Report** `weekly-intelligence-report-v1` (`reports/weekly/<date>.{md,json}`), rendered from the JSON. Sections:
  - week at a glance (code counts);
  - key developments, with items not yet in a Daily Pulse listed first and repeats labelled;
  - trends with evidence and counterevidence;
  - contradictions and open questions;
  - official changes and deprecations;
  - maturity overview;
  - learning priorities;
  - 3–5 suggested reads, filled from the top ranks by code if the model gives fewer;
  - source coverage and methodology;
  - run details.
- **Statuses:**
  - `published`: at least one theme.
  - `partial`: synthesis or verification did not run.
  - `insufficient_evidence`: no theme passed the rules.
  - `no_new_research`: makes no model call.
- **Word target:** 2,000 words (body without the coverage section); questions are dropped first, then the last themes.
- **Persistence** (migration 9, additive tables only): `trend_snapshots`, `trends` (`distinct_works >= 2` enforced by a CHECK), `lab_candidates` (up to 3, from published themes, for the Sunday Lab), plus claims (all statements, with their check and verification results), `reports` and `report_items`.
- **Config:**
  - `settings.weeklyIntelligence`;
  - `roles.trend-analyst` 4,000 output tokens;
  - a refine that the Saturday plan (2 × 1,500 + 4,000 + 2,500 = 9,500) fits the 12,000-token output cap;
  - `models.json` `roles.trend-analyst` (gpt-6-luna / low, same as the other roles; no terra override);
  - `workflowRoles['weekly-intelligence']` allowed.
  - Budget unchanged: $1.25 / 8 requests / 70,000 in / 12,000 out / 900 s.

### Decisions and recorded conflicts

1. **Weekly-only sources** (user approval 2026-12-25). Each was added one at a time after a robots.txt check (via the fetch agent) and a live `health --cadence weekly` (fetch and parse, no records stored). See "Source adapters". Four are live-tested; OpenReview is not built: it needs a JSON-API adapter for api2.openreview.net (documented in docs.openreview.net API v2, no rate limit stated), venue selection (ICLR / NeurIPS / ICML / COLM) and separate submission / acceptance / peer-review status fields (PROJECT_SPEC). That is a design decision for the user. Chip Huyen and Sebastian Raschka were already daily sources. Weekly sources are collected only by `weekly-intelligence` (cadence `weekly`), never by the daily run. Synthetic fixtures exist for all four, so `--fixture` runs exercise them; Anthropic Engineering re-lists one Anthropic Research post in the fixtures to test cross-source dedupe (one record, two sightings).
2. **Analyst/Reviewer "only if necessary" (AGENTS Saturday plan): 0 calls in this build.** Saturday reuses the verified daily and deep-dive findings instead. A targeted Analyst pass for high-impact unresolved claims is not implemented.
3. **AGENTS "Fact Checker 0–1" vs. a 30-assessment schema:** observations are capped at 3 per theme and changes at 4, so one call always suffices (5 × (1 + 3 + 1) + 4 = 29).
4. **Counts are by first discovery** (`discovered_at`), not publication date (unknown dates are never inferred). The first collection's backfill lands in its first week; that week then has no baseline, so no comparison is made.
5. **Possible duplicates count once for trend evidence**, even though they stay separate records (they are flagged, never auto-merged). This undercounts rather than overcounts. One fixture pair is deliberately two different works with near-identical titles; it counts as one work for themes.
6. "Counterexamples" are code-chosen next-ranked same-topic papers. Code cannot know which ones contradict; the Trend Analyst marks contradicting observations, and the Fact Checker verifies them.

### Phase 4 acceptance (IMPLEMENTATION_PLAN minimum evidence)

| Required case | Test (`tests/integration/weekly-intelligence.test.ts`) | Result |
|---|---|---|
| Evidence-backed trends | publishes a verified theme from ≥ 2 distinct works; links from stored sightings; Markdown = render(JSON on disk) | pass |
| Duplicate repost | one paper on 3 sources = 1 work, 4 sightings; near-duplicate pair = 1 work and no theme; repost of an earlier item not counted | pass |
| Conflicting trends | same-topic counterexample shown as verified counterevidence; `strong` capped at `moderate` | pass |
| Missing prior history | baseline `unavailable`, every topic `no_baseline`, comparable counts null, "growing" hypothesis blocked, horizons "not yet available" | pass |
| Source coverage changes | newly tracked and failing sources excluded from comparable counts with notes; collection-day difference reported | pass |
| Official deprecation vs rumor | first-party deprecation listed and verified; commentary "deprecated soon" omitted as change and as observation | pass |
| No unsupported adoption/deprecation claims | "widely adopted", "industry standard" and "12 papers" blocked; unsupported `declining` / `established` → `unknown` | pass |
| Within budget | 2 calls (Trend Analyst + Fact Checker), ≤ 8, ≤ $1.25; Scout ≤ 2 batches for unscored items only; lowered cap → `partial`, 0 calls, no overspend | pass |
| Idempotency / no reanalysis | rerun `skipped`; `--force` → revision 2 with 0 paid calls (2 cached) | pass |
| Prompt injection | item text only inside `<data>`; system prompts equal the prompt files | pass |

Comparable coverage metrics and explicit limited-history status: in the snapshot and in the "Week at a glance" and "Source coverage and methodology" sections. Live quality: **not evaluated** (mock only).

### Files

`src/workflows/weekly-intelligence.ts`, `src/commands/weekly-intelligence.ts`, `src/services/trend-snapshot.ts`, `src/services/scout-input.ts`, `src/database/weekly-repository.ts`, `src/agents/trend-analyst.ts`, `agents/trend-analyst.md`, `src/reporting/weekly-{report,markdown}.ts`, migration 9, `mockTrendAnalyst` in `src/llm/mock-roles.ts`, `tests/weekly-helpers.ts` (synthetic corpora written into the DB), `tests/integration/weekly-intelligence.test.ts` (19 tests) and `tests/unit/weekly.test.ts` (8 tests). Example: `examples/weekly-intelligence.fixture.{md,json}` (**synthetic**: fixture items, mock model; baseline unavailable because the fixture history has a single day).

## Deep-dive model and prefilter tightening (2026-12-25, user decisions)

**Deep dive on gpt-6.1-terra.** OpenAI's pricing page (developers.openai.com/api/docs/pricing, read 2026-12-25) has no "gpt-6-terra"; the terra model listed is `gpt-6.1-terra`: Standard short context $1.00 input / $0.05 cached input / $5.00 output per 1M tokens (10x gpt-6-luna's $0.10 / $0.01 / $0.50; long-context rates above 272,000 input tokens do not apply to our requests). The page does not say how reasoning tokens are billed; the budget counts them as output, as before. Configuration: `config/models.json` gains an optional `workflowRoles` override; `wednesday-deep-dive` uses `gpt-6.1-terra` (reasoning effort `low`) for Analyst, Reviewer, Educator and Fact Checker; the Daily Pulse keeps `gpt-6-luna` for Scout and Fact Checker. Every override model must have a pricing entry (validated). `requestTimeoutMs` raised to 120,000 for slower calls. Estimated deep dive about $0.04-0.06 per run (measured luna tokens x 10). **Not live-tested**: whether terra accepts reasoning effort `low`, its token use and its quality are unknown until the next live deep dive.

**Prefilter v3 (`config/topics.json`, edited on the user's file; priorities and weights unchanged).**
- Generic single words replaced by phrases: production-ai-engineering (production, deployment, serving, latency), reliability-observability (reliability, robustness, monitoring; `safety monitor` added), inference-efficiency (quantization, distillation), fine-tuning (fine-tuning, fine tuning), multimodal (multimodal, vision-language).
- llm-evaluation recall restored after "benchmark" was removed: 14 evaluation phrases added (e.g. `llm judge`, `agent evaluation`, `evaluating llm`, `metamorphic testing`, `test case generation`).
- New optional `titleKeywords` per topic: llm-evaluation counts `benchmark`, `benchmarking`, `evaluating`, `evaluation`, `testing`, `eval` only in the title and only when the text mentions LLMs or agents.
- New `minCandidateScore` 0.6: a paper must match at least one high or critical topic (a medium topic plus two corroborating medium/low topics is 0.575, still below). Filtered papers keep their matched topics for audit (`below_min_score:<score><<min>`).
- Measured on all 2,635 papers collected 2026-12-21..25: pass 1,472 (56%) -> **935 (35%)**; Scout-relevant papers (score >= 65) kept 36/36; published papers kept 13/13; evaluation-titled LLM papers passing 124 -> 173 of 175. Per arXiv announcement day: 133-284 candidates (before 181-448). Caveat: the relevance check covers only the 36 papers the Scout scored >= 65.
- Applies to newly collected versions (`prefilter-v3`); stored versions keep their earlier result.
- Rejected option: requiring an LLM/agent mention for every paper lost 4 of 36 relevant papers.

**Daily cap raised to 300 candidates (user decision 2026-12-25).** ARCHITECTURE.md, AGENTS.md, `HARD_BUDGET_LIMITS` and `config/settings.json` updated together: Daily Pulse 20 requests / 160,000 input / 28,000 output tokens / 600 s deadline (was 8 / 48,000 / 9,000 / 420 s); `dailyCandidateCap` 300 (was 60); up to 15 score-only Scout batches of 20 plus 1 brief call (AGENTS.md hard maximum of 25 per batch unchanged). The $0.15 daily and $20 monthly dollar caps are unchanged, so the $18.40 monthly bound still holds. Arithmetic from the 2026-12-25 live sizes: at the 15th score call, reserved input about 145,700 of 160,000 and output 19,300 of 28,000 with the brief and Fact Checker allocations held; worst case at every token cap $0.030 per run; expected about $0.022 per full day on gpt-6-luna (about $0.50/month on announcement days). Sequential calls: about 15 x 5-16 s plus 90-130 s collection, within 600 s. Offline-tested only; the first live run at this size is the next Daily Pulse.

## Live Daily Pulse 2026-12-25 (two-stage Scout and post list)

Command: `daily-pulse --llm openai --max-cost 0.05` (gpt-6-luna, reasoning effort low; `liveEnabled` set true for this run only, back to false afterwards). Report `reports/daily/2026-12-25.md` rev 1, status `partial` (source health warnings, below).

| Call | Input tokens | Output tokens (reasoning) | Latency |
|---|---:|---:|---:|
| Scout score batch 1 (20) | 8,266 | 892 (36) | 5.4 s |
| Scout score batch 2 (20) | 8,110 | 1,029 (172) | 15.7 s |
| Scout score batch 3 (20) | 8,053 | 1,098 (219) | 4.6 s |
| Scout briefs (6) | 3,515 | 1,312 (175) | 8.3 s |
| Fact Checker (15 claims) | 3,882 | 610 (0) | 5.6 s |

- **60 of 60 capped candidates scored** in 3 calls (yesterday: 8 of 60 in the same budget class). 45-55 output tokens per candidate including reasoning, under the 1,500 cap with about 30 % headroom; no truncation, no repairs. Totals 31,826 in / 4,941 out; **$0.005465** committed = actual. Month to date $0.026104.
- 1,098 candidates were in the window (yesterday's first-run backfill falls in it), 1,038 over the cap of 60. 35 scored candidates were below threshold; 5 items published, 0 withheld.
- Post list: 17 new posts from 6 sources (Simon Willison 8, LangChain 3, OpenAI 2, Sebastian Raschka 2, Anthropic Research 1, The Batch 1), links as published.
- **Defect found and fixed (offline-tested only):** all 5 Scout caveats were `partially_supported` and dropped. The score batches see abstracts cut to 1,200 characters, so the Scout wrote "the abstract is truncated"; the Fact Checker checks the full stored abstract and could not support that. Fix: the brief call now receives the same full stored abstract the Fact Checker sees (bounded at 4,000 characters; its budget hold is sized from the longest abstract in the pool), and prompt `research-scout-brief-v2` forbids caveats about the abstract itself (code adds access caveats). Published items still had a code caveat ("Assessed from the abstract only").
- **Defect found and fixed (offline-tested only):** the post list said "possibly incomplete: simon-willison", but Simon Willison was `degraded` only by category monitoring (new feed tags "bluesky", "sqlite"; 30/30 entries accepted, 0 rejected), so no post was missing. A source now marks the list incomplete only when it could have lost posts: not `ok`, `structure_changed`/`fetch_failed`/`blocked`, truncated coverage, or unparsed units (`mayHaveMissedPosts`, unit-tested with this live case). The published report on disk is left as written (no history rewrite).
- arxiv-cs-ai/cs-lg/cs-cl `degraded` = collection cap reached (400 per category, "coverage truncated"); that limits papers, not the post list.

## Daily list of new posts (2026-12-25, user request)

User request: for the blog sources, "only the list of all new articles published on the listed sources per day with the link to that article", so each can be opened with one click.

- The Daily Pulse report (schema `daily-pulse-report-v2`) gains `articles`: every non-paper item (all RSS and HTML sources: practitioner blogs, vendor research, The Batch, LangChain) **first discovered** in the slot window, whatever the topic prefilter decided. Each entry: title, source, other sources it was seen on, publication date (or "date unknown"), and the link exactly as the source published it (first sighting's original URL; the canonical URL is normalized for dedupe, e.g. drops `www.`). Grouped by source, newest first, rendered before Source coverage. Deterministic: no model calls, no ranking, no summaries.
- Decision (interpretation of "only the list"): posts are no longer sent to the Scout or published as ranked items, which leaves the Scout budget for papers. Reversible with `dailyPulse.rankArticles: true` (then posts are ranked as before and still listed).
- Honesty: an article source that failed or was unhealthy is named as "possibly incomplete"; an empty list says whether all sources ran. Collection-level filters the user configured (OpenAI categories and keywords) still apply, so the list is "all new posts that passed the source's configured filter".
- Limits: `dailyPulse.maxListedArticles` 100 per report (the rest are counted, not shown). The list does not count toward the 900-word research body.
- Safety: titles are escaped; links must be http(s) (schema and renderer both refuse other schemes); no URL is fetched.
- First live run after this change: the window starts at the previous slot, so the first list shows posts discovered since then. During the first-run backfill of a newly added source, all of its posts in the 7-day backfill appear once.
- Verification: offline only. Fixture run lists 14 synthetic posts from 6 sources. New tests: completeness incl. prefilter-rejected posts, original links, papers-only Scout input, `rankArticles` on, cap with count, incomplete-source note, hostile-title escaping and non-http refusal.

## Budget limits and two-stage Scout (2026-12-25)

**Why.** Only 22 of 1,909 papers collected in the first live week had a Scout score. The bottleneck was the Daily Pulse output budget (4,000 tokens): Scout batches of 8 with briefs used 1,300-1,500 output tokens each, so about 16 papers a day were ranked, and the 60-candidate cap was never reached. Dollar caps never bound: at gpt-6-luna prices a run at the full old token caps costs at most $0.0044 (daily) / $0.011 (deep dive).

**Limit changes (user decision 2026-12-25; ARCHITECTURE.md, AGENTS.md, `HARD_BUDGET_LIMITS` and `config/settings.json` updated together).** Dollar caps and the $20 monthly cap are unchanged, so the $18.40 monthly bound in ARCHITECTURE.md still holds.

| Limit | Old | New |
|---|---|---|
| Daily Pulse requests / input / output / deadline | 6 / 24,000 / 4,000 / 300 s | **8 / 48,000 / 9,000 / 420 s** |
| Deep dive requests / output | 6 / 10,000 | **7 / 15,000** (input 60,000 unchanged) |
| Role output caps: Scout score, Scout brief, Fact Checker (daily), Fact Checker (deep dive), Analyst, Reviewer, Educator | 1,500 (one Scout call type), -, 1,000, 1,400, 2,500, 1,200, 2,500 | 1,500, **1,800**, **2,000**, **2,000**, **3,000**, **1,500**, **3,000** |
| Scout batch | 8 with briefs, up to 4 batches | **20 score-only, up to 3 batches + 1 brief call for ≤6** |

Config validation now also rejects daily role caps that cannot fit the daily output cap (3 × 1,500 + 1,800 + 2,000 = 8,300 ≤ 9,000), as it already did for the deep dive (3,000 + 1,500 + 3,000 + 2 × 2,000 = 11,500 ≤ 15,000).

**Spec conflict resolved by the stricter rule.** The proposal was "≤30 per score-only call"; AGENTS.md keeps a hard maximum of 25 per Scout batch and "Scout 1-4 batches" per daily run. Neither was relaxed: score batches are 20 (3 batches cover the 60-candidate cap) and the brief call is the fourth Scout call. AGENTS.md's daily request maximum (6) and Wednesday maximum (6) were updated to 8 and 7 to match the approved ARCHITECTURE.md numbers.

**Two-stage Scout.** One logical role (AGENTS.md Role A), two prompts and schemas:
- `research-scout-v3` / `scout-score-v1`: per candidate only `topics` (≤4), `scores` as a 5-value array `[relevance, novelty, applicability, evidence, reproducibility]`, `confidence`, `disposition`. No prose.
- Code computes totals and a shortlist: rankable, total ≥ daily threshold (65), disposition `daily`/`deep_dive_candidate`, the same stable tie-breaks as selection, top `briefCandidates` (6).
- `research-scout-brief-v1` / `scout-brief-v1`: one call for the shortlist returns `rationale`, `missingEvidence` and the brief (contribution, engineering relevance, caveat, evidence ids), or `brief: null` when the abstract gives no basis. Scores, topics and dispositions cannot be changed in this stage.
- Contract narrowing (recorded decision): rationale and missing evidence now exist only for shortlisted candidates; other scored candidates keep scores with an empty rationale.
- Budget: every score batch holds the brief call's and the Fact Checker's allocations, so ranking can never starve either. A failed brief call makes the run `partial` and publishes no unbriefed item; nothing unverified is published.
- Caching: score rows are cached per version as before; the brief's cache key (brief prompt hash, model, schema, score cache key) is stored with the score (migration 8, `scores.brief_cache_key`). A brief from another brief prompt or model is never reused. Old `scout-output-v2` scores are not reused (different prompt hash and schema).

**Verification.** Offline only (mock model). Fixture run: 16 candidates scored in one call, 1 brief call, 1 Fact Checker call (3 calls, previously 2 Scout + 1 Fact Checker for the same 16). **The live token sizes of the new stages are estimates until a live run measures them** (expected about 40 output tokens per scored candidate including reasoning; the 1,500 cap covers 20 at that rate with headroom; a truncated batch is split and retried as before).

Live DB: migration 8 applied 2026-12-25 after a backup (`data/backups/radar-before-migration-8-2026-12-25.db`); additive column only, 22 score rows unchanged.

## Phase 3: Wednesday Deep Dive (2026-12-24)

Command: `npm run radar -- wednesday-deep-dive [--fixture] [--slot YYYY-MM-DD] [--paper ARXIV_ID] [--force] [--max-cost USD] [--dry-run] [--llm mock|openai]`. It uses scores stored by the Daily Pulse; it does not collect.

### Decisions and recorded conflicts

- **Full-text source: arXiv HTML only.** Checked 2026-12-23 (arxiv.org/robots.txt, Terms of Use, the accessible-HTML help page): `/abs`, `/html` and `/pdf` are allowed for `User-agent: *` with `Crawl-delay: 15`. Content may be stored for personal use, with links back to arXiv. HTML exists for most papers, not all. The app fetches the **version-pinned** abstract page (`/abs/<id>v<n>`), follows only an `/html/<same id>v<n>` link on an approved host (`deepDive.fullText.approvedHosts`: `arxiv.org`), and checks robots.txt for both. Requests share the rate-limit group `arxiv-web` (≥ 15 s apart, 1 connection; config refuses < 1 s). No PDF parsing (no dependency added). Model-produced URLs are never fetched.
- **Extraction** (`src/collectors/arxiv-fulltext.ts`) uses semantic structure only: `<article>`, `<section id="S…">` ids, h2–h4 headings, `<p>`, `<figure><table>`, `<figcaption>`, `<math alttext>`. It skips scripts, navigation, footers and the bibliography. Access level comes from counts: `full_text` needs ≥ 3 sections, ≥ 10 paragraphs and ≥ 5,000 characters; `partial_text` needs ≥ 1 / 3 / 1,500; anything less is treated as `abstract_only`. A 200 page with little text is therefore never claimed as full text (EVALUATION critical failure "falsely declared full-text access").
- **Storage:** only bounded excerpts are kept, never the whole paper: each unit is ≤ 1,200 characters, ≤ 80 units, ≤ 30,000 characters per paper. Selection is section-balanced (one unit per category first, then shares: method 30 %, evaluation 35 %, introduction 12 %, limitations 10 %, background 8 %, conclusion 5 %; tables and numeric paragraphs are preferred in evaluation). Excerpts go in `evidence` with `ordinal`, `section_id` and a locator such as `§5 Results, ¶1`. `paper_texts` records access, reason, outline, hash and URLs per version. A paper version is fetched once: later runs reuse stored text. An unreachable robots.txt or a network error stores nothing (a temporary failure, retried next run). A robots refusal, 404 or missing HTML link is stored as `abstract_only` with its reason.
- **Selection:** the best rankable paper (latest score total, then `deep_dive` disposition, date, id) first seen in the 7 local days before the Wednesday slot, excluding versions already in a published/partial/limited deep dive. If the window is empty, the backlog is used, with a warning. `--paper` overrides. Up to 3 candidates are tried for full text; the first full or partial text wins, otherwise the best candidate gets an abstract-only note. A **new arXiv version** is a new candidate; its changed text changes the role-cache keys, so nothing is reused.
- **Role plan (5 calls, cap 6):** Research Analyst → Critical Reviewer → Fact Checker (analysis claims) → Technical Educator (verified claims only) → Fact Checker (lesson text and corrections). Every call reserves budget first, and the plan **holds** capacity for the later verification calls. An optional step is skipped before it would starve verification. Output caps: Analyst 2,500 + Reviewer 1,200 + Educator 3,100 + Fact Checker 2 × 1,400 = 9,600 ≤ 10,000 output tokens per deep dive; config validation rejects caps that do not fit.
- **One correction cycle:** reviewer `narrow` replaces the claim text (marked `revisedBy: reviewer`) before fact-checking; reviewer `remove` omits it. A Fact Checker `proposedCorrection` for a partially supported claim is verified once in the second Fact Checker call and replaces the text only if `supported`. There is no further loop.
- **Deterministic gates before any model verification:** cited evidence must exist; every number in a claim must appear in its cited excerpts (`45%` not in the evidence → omitted before the Fact Checker sees it); lesson numbers must appear in the claims they build on; no URLs in generated text; result values must appear in the claim text; interpretations are allowed only in implications and limitations. Quiz answers and explanations are verified separately; an item is dropped if either fails.
- **Statuses:** `withheld` if fewer than 3 verified analysis statements or no verified innovation claim (no body published). `limited` if only the abstract was available: labelled "Limited note", with methodology, results and critique sections marked "Not available from the abstract". `published` if every required section (takeaway, innovation, methodology, results, critique, implications) and 3 quiz questions are verified. `partial` otherwise. `no_suitable_paper` if nothing is ranked. Reports carry status reasons, omissions, candidate attempts and run details.
- **Caching:** `role_output_cache` (migration 6) keys outputs by role, prompt hash, schema version, provider, model, effort and exact input. A forced re-run of a slot re-studies its own paper with 0 paid calls and no refetch. Cache hits are recorded in `agent_runs` as `cache_hit`.
- **Prompts:** research-analyst-v1, critical-reviewer-v1, technical-educator-v1, fact-checker-v3 (adds evidence locators and the paper outline, so "the paper does not report X" can be contradicted when a matching section exists). Learner profile: QA / test engineer, TypeScript, intermediate AI engineering, about 30 minutes.
- **Conflict noted:** the spec's 1,400–2,000 words is a target for model-written lessons. Code enforces a maximum (`deepDive.maxWords` 2,200, trimming optional parts first) but not a minimum: padding to a word count would add unverified text. The mock produces about 490 words.
- **Models:** the three new roles are optional in `config/models.json`. A deep dive with `--llm openai` refuses to start until each has a model and pricing ("no model configured for research-analyst").

### Files

`src/collectors/arxiv-fulltext.ts`, `src/services/paper-text.ts`, `src/agents/{analyst,reviewer,educator}.ts`, `agents/{research-analyst,critical-reviewer,technical-educator}.md`, `agents/fact-checker.md` (v3), `src/llm/mock-roles.ts` (mock roles), `src/reporting/deep-dive-{report,markdown}.ts`, `src/database/deep-dive-repository.ts`, `src/workflows/deep-dive.ts`, `src/commands/deep-dive.ts`, `src/scheduling/slots.ts` (`weeklySlot`), migration 6, `settings.deepDive` and the role limits in `src/schemas/config.ts`. Fixtures in `tests/fixtures/arxiv-web/` are **synthetic** (an invented paper in arXiv's HTML structure, abstract pages with and without an HTML link, a revised v3, robots variants). Example output: `examples/deep-dive.fixture.{md,json}` (synthetic, mock model).

### Phase 3 acceptance (IMPLEMENTATION_PLAN)

- [x] Fixture deep dive covers methodology, results (table with units, baseline, condition), limitations and critique, quiz with separate answers, and practical implications (`tests/integration/deep-dive.test.ts`).
- [x] Abstract-only access is distinguished: `limited` status, labels, abstract-only sources, no HTML link; robots refusal and temporary failures handled separately.
- [x] Original citations: every source is the version-pinned abstract or HTML URL plus section locator, resolving to stored evidence of that version.
- [x] Unsupported claim blocked: an invented benchmark number is omitted before any model call sees it; a contradicted claim is omitted and the Educator never receives it; an unsupported quiz figure is dropped.
- [x] Reviewer correction applied and verified (`revisedBy: reviewer`, `supported`).
- [x] No redundant ingestion or repeated analysis: exactly 3 requests (robots, abstract page, HTML); stored text reused for a manual re-pick; the same version is not studied in a later week; `--force` makes 0 calls; a new version is studied again with fresh calls.
- [x] Within budget: 5 calls ≤ 6, cost ≤ $1.00, a low `--max-cost` makes 0 calls and withholds; reservations reconciled per run.
- [x] Prompt injection in paper text stays in the data block and never reaches published text.
- [x] **Live deep dive** (2026-12-24, user approval, gpt-6-luna for all roles, `reasoning.effort: low`, `--max-cost 0.25`): see "Live deep dive" below. Quality was judged by reading one report and spot-checking its figures against the stored excerpts; there is no systematic evaluation yet.

### Live deep dive (2026-12-24)

Paper: arXiv 2612.34363v2, "Co-Optimizing Compute and Network for Fast KV Cache Migration Across LLM Agents" (top-ranked rankable paper, Scout disposition `deep_dive_candidate`), chosen with `--paper` because the 2026-12-23 slot window predates everything the live database has seen (its first collection was 2026-12-23 16:54, after the slot). A live Daily Pulse ran first (2026-12-24: 3 verified items, 3 calls, $0.002752).

| Revision | Result | Cause and fix |
|---|---|---|
| r1 | `partial`: 19 verified claims, no critique, lesson or quiz. 4 calls, $0.005689 | (1) The Analyst check required the result value verbatim in the claim (`2.1 – 7.6×` vs the claim's spelling), so a schema repair cost a second Analyst call. That left 60 tokens too few under the 10,000-token output cap for the Reviewer plus the held verification calls, so the review was skipped (correct fail-closed behaviour). (2) The Educator takeaway exceeded 450 characters / 6 claim ids, limits its prompt never stated; the repair no longer fit the budget. Fixes: result values are matched by their numbers (`resultValueInText`); prompt technical-educator-v2 states every limit, schema technical-lesson-v2 allows 700 / 10 |
| r2 | `withheld`: 0 claims. 2 calls (+1 cached), $0.002057 | I had lowered the Fact Checker cap to 1,300 tokens; with the Reviewer now running it had 23 claims and its answer was truncated, so nothing could be verified (fail-closed). Fixes: fact-checker-v4 leaves explanations empty for supported claims; the workflow sizes each Fact Checker batch to its output cap (`factCheckCapacity`: (cap − 250) / 45 claims, required sections first; the rest are omitted as "not verified: more claims than one verification call can answer"). Caps back to Educator 2,500, Fact Checker 1,400 (total 9,000 ≤ 10,000) |
| r3 | **`published`**: full text, 43 verified claims, 0 omitted, 3 quiz questions with answers, 1,315 body words. 4 paid calls (+2 cached: Analyst, Reviewer), 21,519 in / 4,249 out tokens, **$0.004280** | Review of the report: sections cited paragraph by paragraph; results table with units, baselines and conditions; limitations stated as the authors'; artifact availability stated as unknown. Spot check against the stored excerpts: testbed (16 A100s, two servers), 51.2–86.7 % TTFT reduction and 2.1–7.6× throughput at 100 Gbps over nine model pairs, ≤ 2.1 % task-score loss, 0.04 % memory: all as reported. Two defects found: the critique listed the same limitation twice (analyst point and reviewer note), and the second Fact Checker call needed one repair (lesson statements cited more than 4 evidence ids). Fixed after r3 (deterministic near-duplicate removal; Fact Checker schema fact-check-output-v4 allows 12 ids, prompt fact-checker-v5). Both fixed after r3 and confirmed in r4 |
| r4 (confirmation run) | `partial`: 36 verified claims, 5 omitted, 1 of 3 quiz questions. 3 paid calls (+2 cached: Analyst, Reviewer), **$0.003169**, **0 repairs** | Fixes confirmed: both Fact Checker calls valid on the first attempt (fact-checker-v5), and the critique lists 4 distinct points (r3: 6, with 2 duplicates). `partial` because the Fact Checker caught real overreach in the new Educator output: the takeaway generalized "faster throughput than full recomputation", the results paragraph dropped the scope of the 2.5–5.5× figure (Mistral-7B → OpenHermes only), one methodology claim counted "six settings", and two quiz parts were unverifiable (one was a sentence fragment). Omitted, not published: correct fail-closed behaviour. The single correction cycle is spent on analysis claims, so lesson text is not corrected again. The Educator output varies between runs (its input changed with the Fact Checker results), so r3 and r4 differ |

Live spend 2026-12-24: Daily Pulse $0.002752 + deep dives $0.005689 + $0.002057 + $0.004280 + $0.003169 = **$0.017947**; month to date in the ledger $0.020639 (includes the earlier smoke test's 2026-12-23 rows). `liveEnabled` is back to `false`. The Daily Pulse also uses the Fact Checker, so it now runs on fact-checker-v5 (empty explanations for supported claims, up to 12 evidence ids), which is not yet live-tested in the pulse.

## Phase 2: Daily Pulse MVP (2026-12-23)

### Decisions and recorded conflicts

| Decision | Reason |
|---|---|
| OpenAI Responses API called over plain HTTPS (`src/llm/openai.ts`), no SDK, no dependency added | The official SDK retries twice by default (openai-node README), and every dispatched attempt must be budgeted. Contract checked against developers.openai.com API reference on 2026-12-23: `max_output_tokens` includes reasoning tokens; strict `text.format` json_schema; documented `status`, `incomplete_details.reason`, `usage` fields; `x-request-id` header |
| Provider requests leave only through `src/http/provider-transport.ts` | One configured HTTPS endpoint, public-address check, `redirect: 'error'`. A local refusal is "not dispatched" and releases its reservation; anything else keeps it |
| Mock is the default (`--llm mock`); OpenAI needs `--llm openai` + `liveEnabled` + user-supplied `config/models.json` + key env var, and is refused in dry runs | CLAUDE.md / ARCHITECTURE. `config/models.example.json` ships with `null` models and no prices: **no model ids or prices are guessed** |
| Token estimate without a tokenizer: `ceil(bytes/3 × 1.1) + 32` | Conservative fallback (ARCHITECTURE). Output is bounded exactly by `max_output_tokens`. Actual input above the estimate is an overage, which halts paid activity |
| Budget ledger (`src/budget/ledger.ts`, table `budget_ledger`): integer micros; cost, input tokens, output tokens and a call slot reserved in one `BEGIN IMMEDIATE` transaction against the run caps and the monthly cap; reconciled from usage; unknown outcome → `uncertain` (reservation kept, also across restarts); actual above reservation → `overage`, which blocks all further reservations until reviewed | ARCHITECTURE "Binding budget configuration" |
| Verification allocation is held (`BudgetHold`) during ranking | ARCHITECTURE: "reserve capacity for verification first". Scout batches shrink (15 → 7 → 3) and then stop when the hold would be touched |
| Synthetic mock prices (`MOCK_PRICING`, labelled) exercise run caps; mock spend never counts toward the monthly $20 | Lets fixture runs test budgets without polluting real monthly spend |
| **Conflict:** PROJECT_SPEC says "known weight is at least 60" and also "< 60% of total". The weights sum to 105, so these differ (60 vs 63) | Stricter reading applied: at least 60% of the total weight (63). Recorded per the fail-closed rule |
| **Conflict / capacity:** AGENTS.md plans Scout 1-4 batches of 15, but the daily output cap is 4,000 tokens and each call reserves its full `max_output_tokens` (Scout 1,500, Fact Checker 1,000) | Caps win. In practice ≤ 2 Scout batches (~30 candidates) fit per day; extra candidates are counted as `notScoredBudget` and stay eligible, with cached scores, the next day. Briefs are requested only for `daily` / `deep_dive_candidate` items to keep output small |
| Scout scores cached per item version under key (prompt hash, model, schema version, scoring version, candidate input) | Unchanged candidates are never re-ranked (ARCHITECTURE caching rule) |
| Daily evidence = the stored abstract (`abstract_only`) or the title (`metadata_only`), in table `evidence` | No full text in the daily stage (spec). The report says which |
| Claims: contribution (`source_fact` / `author_reported_result`), engineering relevance and caveat (`interpretation`). Deterministic checks first (URL in claim, foreign evidence ids, numbers absent from evidence); then one batched Fact Checker call | EVALUATION pipeline steps 1-2. An item is published only if its contribution is `supported`; interpretations need `supported` or `not_applicable` |
| If verification cannot run, items are listed with metadata only and the summary withheld (`partial`) | "Publish only verified material" |
| Report status: `published`, `partial` (any source problem, budget stop, unscored candidates or withheld item), `no_significant_updates` (only when the run was complete), `operational_status` (all sources failed) | A budget stop must never read as "no news" |
| Late label only when dated more than `overlapHours` (48 h) before the window | Normal arXiv announcement lag is not "late" |
| Slot = 07:00 Europe/Prague (DST-aware); window = previous slot (exclusive) to this slot; candidates = unpublished versions first seen after the previous slot | ARCHITECTURE scheduling. Items discovered later than the slot (late run) are offered in that run and never lost |
| Idempotency: one report per slot unless `--force` (new revision); `workflow_leases` row prevents overlapping runs; an `operational_status` slot may be retried | ARCHITECTURE idempotency. Published versions are excluded from later reports (`report_items`) |
| Report files written to a temp file and renamed inside the DB transaction that records the report and marks items | Atomic publication; file names come from code (date, revision) |
| Word limit 900 (body) enforced by dropping lowest-ranked items | PROJECT_SPEC delivery contract |

### Files

- Config: `settings.json` gains `dailyPulse` and `roles` blocks; `config/models.example.json`; `modelsFileSchema` (endpoint fixed to the documented URL, every configured model must have a price with `sourceUrl` and `verifiedAt`).
- Migration 4: `budget_ledger`, `agent_runs`, `scores`, `evidence`, `claims`, `reports`, `report_items`, `workflow_leases`.
- `src/budget/ledger.ts`, `src/llm/{types,openai,mock,mock-roles}.ts`, `src/http/provider-transport.ts`.
- Roles: `agents/research-scout.md`, `agents/fact-checker.md` (versioned prompts with the required sections and synthetic examples); `src/agents/{runner,scout,fact-checker}.ts` (Zod output, strict JSON schema, semantic id checks, one repair, `agent_runs` audit).
- `src/services/{scoring,verification}.ts`, `src/scheduling/slots.ts`, `src/reporting/{daily-report,markdown,write}.ts`, `src/database/pulse-repository.ts`, `src/workflows/daily-pulse.ts`, `src/commands/daily-pulse.ts`.
- CLI: `daily-pulse [--fixture] [--llm mock|openai] [--slot] [--force] [--max-cost] [--no-collect] [--dry-run] [--now]`, `costs [--month]`.
- `examples/daily-pulse.fixture.{md,json}`: **synthetic** example output (fixture items, mock model).

### Phase 2 acceptance (IMPLEMENTATION_PLAN minimum evidence)

- [x] No items: Scout rejects everything → `no_significant_updates`, 0 Fact Checker calls.
- [x] Relevant items: ≤ 5 items, each with verified claims, original link, coverage table and costs.
- [x] Repeated items: same slot → `skipped`; `--force` → revision 2 without republishing; next day excludes published versions; unchanged candidates use cached scores (0 Scout calls).
- [x] Unsupported claims: Fact Checker `unverifiable` → item withheld; a number absent from the evidence is blocked before any model call.
- [x] Partial outage: one malformed source → `partial`, disclosed in coverage and warnings; all sources failing → `operational_status`, no model calls.
- [x] Budget exhaustion: tiny cap → 0 calls, run `budget_exceeded`, report `partial`; mid-run stop keeps verification; many small batches stay ≤ 6 calls and ≤ $0.15.
- [x] All rendered citations resolve: report integrity check, item URL = stored canonical URL, evidence ids belong to the item; Markdown re-rendered from the JSON equals the written file.
- [x] Mock call ceiling enforced (≤ 6 per daily run) and asserted.
- [x] Live paid smoke test (2026-12-23, user-approved, `gpt-6-luna`): see "Live smoke test" below.

### Live smoke test (2026-12-23)

Model `gpt-6-luna` for both roles (user choice). Price $0.10 input / $0.01 cached / $0.50 output per 1M tokens, and supported `reasoning.effort` values (`none`, `low`, `medium` default, ...), from developers.openai.com/api/docs/pricing and /models/gpt-6-luna, read 2026-12-23. `config/models.json` is local (contains no secret). `liveEnabled` was switched on only for the runs and is back to `false`.

| Run | Result |
|---|---|
| 1a fixture sources, Scout v1, batch 15, default effort | Scout output truncated at `max_output_tokens` (1,500); batch lost. 0 items. $0.0012 |
| 1b Scout v2 (shorter fields, ≤3 briefs/call), batch 8, truncation fallback | 8-batch still truncated; fallback retried with 4; reasoning ≈ 55% of output tokens. 1 item. $0.0021 |
| 1c + `reasoning.effort: low` | 2 Scout calls (1,184 / 1,096 out, 194 / 346 reasoning), 16/16 scored, Fact Checker ok, 2 items. $0.0020 |
| 2a real sources, live DB | Scout ok; **Fact Checker truncated** (15 claims in 1,000 tokens) → all summaries withheld, metadata only (correct fail-closed). $0.0029. Kept for reference outside the repo |
| 2b Fact Checker v2 (short `k1`/`e1` aliases instead of stored ids, ≤20-word explanation) on a fresh live DB | **Report published with 5 verified items** (`partial` only because of the first-run backfill: 620 candidates over the cap of 60). 3 calls, 9,064 + 3,157 input / 3,486 output tokens. **$0.002692** actual of $0.05 cap. 15 claims: 5 contribution `supported`, 5 relevance `not_applicable`, 5 Scout caveats `partially_supported` (withheld, deterministic caveat shown) |

Budget evidence: every call was reserved before dispatch and reconciled from provider usage with a request id. Reservations always exceeded actual use (input estimate ≈ 1.35× actual). 0 uncertain, 0 overage. Total live spend: 14 calls, 43,371 input / 14,930 output tokens, about $0.0118 (corrected 2026-12-24 from an earlier miscount of 12 calls / $0.0105; the ledger matches the OpenAI usage page's 14 requests and 43,371 input tokens for the project).

Decisions from the smoke test:
- Scout batch size 15 → 8 (config). With the binding 4,000 output tokens/day, ≈ 16 candidates are scored per day; the rest stay eligible.
- A batch truncated at `max_output_tokens` is retried once at half size, never more (calls stay ≤ 6).
- Prompt versions research-scout-v2 / fact-checker-v2, schemas scout-output-v2 / fact-check-output-v2. Old cached scores are invalidated by the prompt hash.
- `agent_runs.reasoning_tokens` added (migration 5), because reasoning counts toward `max_output_tokens`.

## Completed work / files (Phase 1)

- `CLAUDE.md`: repository rules, links to specs.
- Tooling: `package.json`, `tsconfig.json` (strict, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`), `eslint.config.js` (strictTypeChecked), `vitest.config.ts`, `tests/setup.ts` (global `fetch` throws in tests), `.gitignore`, `.env.example`.
- Config + Zod schemas: `config/{sources,topics,settings,schedules}.json`, `src/schemas/config.ts` (hard budget limits from ARCHITECTURE.md enforced: config may lower, never raise), `src/config/load.ts` (cross-file checks, `configVersion` hash).
- HTTP: `src/http/url-policy.ts` (http(s) only, exact host allowlist, no IP literals/credentials/ports, private/link-local/CGNAT/doc ranges blocked incl. IPv4-mapped IPv6, DNS re-resolution check), `src/http/client.ts` (manual redirects re-validated each hop, https→http refused, max 3 redirects, streaming size cap on decompressed bytes, timeout, bounded full-jitter retries on 408/425/429/5xx/network only, Retry-After honored or the request gives up if it exceeds the max delay, ETag/Last-Modified conditional GET), `src/http/rate-limit.ts` (per-group pacing and concurrency; all arXiv sources share one 3 s, single-connection queue per the ToU), `src/http/fixture-transport.ts`.
- Collectors: `src/collectors/{arxiv,huggingface,rss,xml,fetch,types,registry}.ts`. XML is validated and DTD/entity declarations are refused. Feed HTML is reduced to inert text.
- Normalization: `src/services/normalize.ts` (arXiv id/version, DOI, URL canonicalization, dates → UTC ISO or `null`, signatures, similarity).
- Persistence: `src/database/{db,migrations,repository}.ts`. Migration 1 creates: `sources`, `workflow_runs`, `source_fetches`, `research_items`, `item_versions`, `source_sightings`, `authors`, `item_authors`, `topics`, `item_topics`, `possible_duplicates`, `schema_migrations`. Foreign keys are on, queries are parameterized, and work runs in savepoint transactions.
- Pipeline: `src/services/collect.ts` (per-source isolation, windows from cursor − 48 h overlap or a 7/14-day backfill, persist + prefilter in one transaction per source, exploration sample), `src/services/prefilter.ts` (keyword topics, global exclusions, shortlist with stable tie-breaks).
- CLI: `src/cli.ts` with `db:migrate`, `config:check`, `collect [--fixture] [--cadence] [--source] [--now] [--dry-run]`, `status`, `candidates`. JSON logs go to stderr with secret redaction.
- Fixtures (all **synthetic**, titles prefixed `[Synthetic]`): `tests/fixtures/` (arXiv cs.AI/cs.LG pages, malformed cs.CL, HF JSON with a malformed entry, Atom feed with script/injection text, manifest with a 304 route).

Not built (per Phase 1 scope): any LLM call, budget ledger, workflows/reports, scheduler, UI, weekly sources, GitHub adapter.

## Source adapters

| Source | Status | Evidence |
|---|---|---|
| arxiv-cs-ai | **live-tested** (smoke, 2026-12-22) | Dry-run: 400 real entries parsed, 0 rejected, truncated at maxItems. 5-item run: versions (v1/v2/v4), separate published/version dates, categories correct. Total 5 live requests, all spaced ≥ 3 s |
| arxiv-cs-lg, arxiv-cs-cl | fixture (same adapter as cs.AI; not separately live-run) | Contract verified against the arXiv API manual and ToU |
| hf-daily-papers | **live-tested** health check 2026-12-24 (contract verified, see conflict note) | 231 entries over the 8-day first-run window, 200 parsed (`degraded`: `maxItems` 200 hit by the first-run backfill only; a 72 h window is ≈ 150). `p=1` fetched for the two full days. robots.txt `Allow: /` |
| simon-willison (Atom) | **live-tested** health check 2026-12-24 | Feed linked from the homepage ("My Atom feed"). 30/30 entries parsed, 23 in window, `healthy`. Summaries only (long posts truncated by the author's feed). robots.txt disallows only `/admin/`, `/search/` |
| karpathy-blog (Atom `karpathy.bearblog.dev/feed/`) | **live-tested** health check 2026-12-24 | 10/10 parsed; `empty` (newest post 2026-10-31). Current blog |
| karpathy-github (RSS `karpathy.github.io/feed.xml`) | **live-tested** health check 2026-12-24 | 10/10 parsed; `empty` (newest 2026-02-12). Older blog, still used in 2026 |
| chip-huyen (RSS `huyenchip.com/feed.xml`) | **live-tested** health check 2026-12-24 | 10/10 parsed; `empty` (newest 2025-01-16) |
| lilian-weng (RSS `lilianweng.github.io/index.xml`) | **live-tested** health check 2026-12-24 | 53/53 parsed; `empty` (newest 2026-07-04). Summaries only |
| sebastian-raschka (Substack `magazine.sebastianraschka.com/feed`) | **live-tested** health check 2026-12-24 | 20/20 parsed, 3 in window, `healthy`. ~2.6 MB feed (under the 10 MB cap). Personal-site feed not added (likely cross-posts) |
| boris-cherny (Atom `borischerny.com/feed.xml`) | **live-tested** health check 2026-12-24 | 10/10 parsed, 1 in window, `healthy` |
| andrew-ng (The Batch, HTML index `www.deeplearning.ai/the-batch`) | **live-tested** health check 2026-12-24 | No feed, so HTML. Links by path rule `^/the-batch/issue-\d+/?$` (single news stories excluded); title/date/description from `og:title`, `article:published_time`, `description` (the opening of Andrew Ng's letter). 17/17 issue links, 17/17 issue pages parsed, 1 in window, `healthy`. Page meta author is "Analytics DeepLearning.AI", so the source is labelled as the newsletter that opens with his letter, not as his byline. robots.txt allows `*`; it blocks AI-training crawlers (GPTBot, ClaudeBot, CCBot, …) and allows user-directed agents; this tool is a user-directed, low-volume reader under `*`. `maxDetailFetches` 20 so the first run covers the undated index in one pass (≈ 35 s at 2 s spacing); later runs fetch only new issues |
| langchain-blog (HTML index `www.langchain.com/blog`) | **live-tested** health check 2026-12-24 | User decision 2026-12-24: collect the whole company blog (it carries Harrison Chase's posts, which cannot be attributed to him). Links by prefix `/blog/`; title/date/description from `og:title`, JSON-LD `datePublished`, `description`. 18/18 links, 18/18 article pages parsed, 6 in window, `healthy`. robots.txt: sitemap only. `maxDetailFetches` 25, `minIndexLinks` 5 |
| harrison-chase | **unavailable**, disabled; covered by `langchain-blog` | No personal blog or feed. The LangChain blog (`www.langchain.com/blog`, no feed, robots.txt has no rules) has 583 posts in its sitemap, but authorship is not machine-readable: JSON-LD `author` and `meta author` are "LangChain Accounts" on every post, and bylines and the "Harrison's In the Loop" series label exist only in CSS-classed CMS markup (`w-dyn-item`, `blog-author-name-item`). No author or category URLs exist. Filtering to his posts would break the project's no-CSS-classes rule |
| openai-research (RSS `https://openai.com/news/rss.xml`, category `Research`) | **live-tested** health check 2026-12-22 | 1,490 items parsed, 0 rejected; 215 tagged Research; 1 in window |
| anthropic-research (HTML index) | **live-tested** health check 2026-12-22 | robots.txt allows. 21/21 article links with title and date (cross-checked against article meta and embedded data); 4/4 article pages parsed |
| anthropic-alignment (HTML index) | **live-tested** health check 2026-12-22 | robots.txt has comments only. 32/32 links with title and date (from "Published …" on the index; article pages have no date meta). `empty`: latest post 2026-12-09 is outside the window |
| google-research-blog (RSS `research.google/blog/rss/`, weekly) | **live-tested** health check 2026-12-25 | Official feed linked in the blog footer. 100/100 parsed, 8 in the 14-day window, `healthy`. robots.txt `Allow: /`. Kind `lab-blog` (first-party). Many non-AI-engineering posts (health, earth science): relevance comes from the topic prefilter, no feed filter |
| latent-space (Substack RSS `www.latent.space/feed`, weekly) | **live-tested** health check 2026-12-25 | 20/20 parsed, all 20 in the 14-day backfill window, `healthy`. The feed holds only the latest 20 posts, so a 14-day backfill may miss older posts; a 7-day window normally fits. About half are "AINews" daily roundups (discovery signals, tier 3-4). robots.txt `Allow: /`, `Disallow: /api/`. ~1.2 MB feed |
| deepmind-publications (HTML index `deepmind.google/research/publications/`, weekly) | **live-tested** health check 2026-12-25 | Publications list (no feed; the DeepMind *blog* has an RSS feed, not used). Links by path rule `^/research/publications/\d+/?$`; 30/30 links with title and date. `empty` today (newest 2026-12-04, outside the window). Re-run with `--now 2026-12-10`: `healthy`, 2 in window, article pages 2/2, so dates parse. robots.txt `Allow: /` |
| anthropic-engineering (HTML index `www.anthropic.com/engineering`, weekly) | **live-tested** health check 2026-12-25 | Index links articles under `/research/<slug>` (and `/engineering/`). 24/24 links with title and date; `empty` today (newest 2026-11-25). With `--now 2026-11-28`: `healthy`, 1 in window, article page 1/1. Shares the `anthropic` rate-limit group; posts also on /research dedupe to one record |
| openreview (API v2 `api2.openreview.net`) | **not implemented** | Needs a JSON-API adapter, venue selection and separate submission / acceptance / review status; awaiting user decision. robots.txt only disallows `/*?*email=` |
| GitHub | not implemented | Later phases |

## Test commands and observed results (updated 2026-12-25)

| Command | Result |
|---|---|
| `npm run typecheck` | 0 errors |
| `npm run lint` | 0 problems |
| `npm test` | 26 files, **386 passed, 0 failed, 0 skipped** (through the UI for all four sections, 2026-12-25; 377 after the budget review, 368 after the scheduler, 355 after 5b, 348 after 5a, 313 before 5a, 286 before Phase 4) |
| `schedule --fixture --once` on a scratch DB (2026-12-25, `--now 2026-12-27T09:00Z`) | lock acquired; ran wednesday-deep-dive 2026-12-23, weekly-intelligence 2026-12-26, daily-pulse 2026-12-27, sunday-lab 2026-12-27 (exit 0 each; on an empty DB the deep dive, Saturday and Sunday had nothing to publish); a second tick at 09:30: all `done_before`. `ops` and `retention` (dry run) printed the expected summary |
| `npm run eval` (2026-12-25) | Dataset `radar-eval-dev-v1` digest `f039b5d34679d9ab`: deterministic 24/24 pass, mock_contract 2/2 pass, live_only 4 not run; development 30, held-out 0; critical failures none; release readiness not ready. Report `reports/evals/eval-radar-eval-dev-v1-<stamp>.md/.json` |
| Live DB backup + migration 11 (2026-12-25) | `VACUUM INTO data/backups/radar-before-migration-11-2026-12-25.db` (integrity `ok`, 0 FK violations, 12 table counts identical to the live DB); `npm run db:migrate` applied 11 (`scheduler-slots`); schema 11, integrity `ok`, 0 foreign-key violations, counts unchanged (2,590 items, 2,665 versions, 82 scores, 169 claims, 7 reports, 247 evidence, 24 runs, 24 ledger rows), `schedule_slots` empty, no run left `running`; `ops` reads the live DB |
| Live DB backup + migration 10 (2026-12-25) | `VACUUM INTO data/backups/radar-before-migration-10-2026-12-25.db` (integrity `ok`, 10 table counts identical); `npm run db:migrate` applied 10; schema 10, integrity `ok`, 0 foreign-key violations, counts unchanged (2,590 items, 2,665 versions, 82 scores, 169 claims, 7 reports), `labs` and `lab_outcomes` empty |
| `npm run radar -- sunday-lab --fixture --slot 2026-12-27` (scratch DB, after daily-pulse, deep-dive and weekly fixture runs) | Report rev 1 `published` from the Saturday report of 2026-12-26: 4 candidates (3 offered, deep-dive paper included), safety checks 10/10, lab 55 min with 2 verified research statements, `not_started`; 2 mock calls, $0.0102 committed of $0.50 (synthetic pricing). Rerun skipped. `lab` listed it; `lab --id … --status in_progress --metric accuracy --value 0.75` recorded; unknown metric rejected (exit 1) |
| Live DB backup + `npm run db:migrate` (2026-12-25) | `VACUUM INTO data/backups/radar-before-migration-9-2026-12-25.db` (integrity `ok`, row counts identical); applied migration 9; schema 9, 0 foreign-key violations, existing row counts unchanged (2,590 items, 2,665 versions, 82 scores, 169 claims, 7 reports) |
| `npm run radar -- health --source <id> --cadence weekly` (live, 2026-12-25) | google-research-blog `healthy` (100/100, 8 in window); latent-space `healthy` (20/20, 20 in window); deepmind-publications `empty` (30/30), `healthy` with `--now 2026-12-10` (2 in window, pages 2/2); anthropic-engineering `empty` (24/24), `healthy` with `--now 2026-11-28` (1 in window, page 1/1). Records not stored |
| `health --fixture --source <weekly id> --cadence weekly` | All four `healthy` (2 in window each) |
| `npm run radar -- daily-pulse --fixture` then `weekly-intelligence --fixture --slot 2026-12-26` (Phase 4, scratch DB) | Report rev 1 `published`: with the four weekly fixture sources collected, 22 distinct relevant works (1 possible duplicate counted once), baseline `unavailable` (one day of fixture history), 13 evidence items, 3 themes, 0 changes, 4 suggested reads; 2 mock calls (Trend Analyst, Fact Checker), 0 Scout calls (daily scores reused); $0.0156 committed of $1.25 (synthetic pricing). cs.CL fixture failure shown in coverage |
| Same weekly command again | `skipped`: report already exists for the slot |
| `npm run radar -- daily-pulse --fixture` (two-stage Scout, 2026-12-25) | Report rev 1 `partial` (malformed cs.CL fixture): 16 candidates, 5 items; 3 mock calls (1 Scout score batch, 1 Scout brief call, 1 Fact Checker); $0.018 committed of $0.15 (synthetic pricing) |
| `npm run db:migrate` (live DB, 2026-12-25) | Applied migration 8 (`scores.brief_cache_key`) |
| `npm run db:migrate` (live DB, 2026-12-24) | Applied migration 7: 17 duplicate placeholder versions merged; see open issue 27 |
| `npm run radar -- health --source langchain-blog --source andrew-ng --source anthropic-research --source anthropic-alignment` (live, 2026-12-24) | langchain-blog `healthy` (18/18, 6 in window), andrew-ng `healthy` (17/17), anthropic-research `healthy` (21/21), anthropic-alignment `empty` (32/32); "All checked sources OK" |
| `npm run radar -- health --source andrew-ng` (live, 2026-12-24) | `healthy`: 17/17 issue links titled, 17/17 issue pages parsed, 1 in window |
| `npm run radar -- health --source hf-daily-papers --source simon-willison` (live, 2026-12-24) | simon-willison `healthy` (30/30); hf-daily-papers `degraded` only for first-run truncation (231 found, 200 parsed), paging `p=1` on full days |
| `npm run radar -- health` on the six watchlist feeds (live, 2026-12-24) | All parse 100 %: boris-cherny and sebastian-raschka `healthy`; karpathy ×2, chip-huyen, lilian-weng `empty` (nothing in the 7-day window); "All checked sources OK" |
| `npm run radar -- collect --fixture` | Run `partial` (cs.CL fixture intentionally malformed): 8 items, 8 versions, 10 sightings, 7 candidates, 1 exploration, 1 possible duplicate, **0 LLM calls** |
| Repeat of the same fixture run | 0 new items/versions; identical canonical set; Atom feed answered 304 |
| `collect --fixture --dry-run` | All changes rolled back (status shows 0 records afterwards) |
| `npm run radar -- collect --fixture` ×2 (Phase 1.1) | 1st: HTML sources `healthy`. 2nd: `empty` with no article refetch; Atom `not_modified`; malformed cs.CL `structure_changed` |
| `npm run radar -- health` (live, 3 new sources) | anthropic-research `healthy`, anthropic-alignment `empty`, openai-research `healthy`; exit 0 |
| `npm run radar -- daily-pulse --fixture` (Phase 2) | Report rev 1 `partial` (malformed cs.CL fixture): 16 candidates, 16 scored, 5 items, 15 verified claims; 3 mock calls (2 Scout, 1 Fact Checker); $0.018 committed of $0.15 (synthetic pricing) |
| Same command again | `skipped`: report already exists for the slot |
| `daily-pulse --fixture --force --no-collect` | Revision 2 `published`, 3 further items, 1 call (Scout scores from cache) |
| `daily-pulse --fixture --dry-run --slot 2026-12-21` | Nothing saved, report printed |
| `daily-pulse --llm openai` | Refused: `liveEnabled` is false |
| `daily-pulse --fixture` then `wednesday-deep-dive --fixture --slot 2026-12-23` (Phase 3) | Report rev 1 `published`: [Synthetic] 2612.90001v2, `full_text` (11 sections, 21 paragraphs, 1 table), 25 claims, 0 omitted, quiz 3; 5 mock calls (Analyst, Reviewer, Fact Checker ×2, Educator), 12,709 in / 3,546 out tokens, $0.0269 committed of $1.00 (synthetic pricing). 490 body words (mock is extractive; see open issue 22) |
| Same command again | `skipped`: report already exists for the slot |
| `wednesday-deep-dive --fixture --slot 2026-12-23 --force` | Revision 2 `published`, same paper, **0 calls (+5 cached)**, no refetch |
| `wednesday-deep-dive --fixture --slot 2026-12-23 --dry-run` | Report printed; table counts identical before/after, no files written |
| `wednesday-deep-dive --slot 2026-12-24` | Refused: "2026-12-24 is a thursday, not a wednesday" |
| `wednesday-deep-dive --fixture --paper 2612.90007` | `withheld`: abstract-only fixture page (no HTML link), 2 verified statements < 3 |

Phase 1 acceptance evidence (IMPLEMENTATION_PLAN.md minimum test evidence):

- [x] ≥ 2 source fixtures with duplicate/version cases: same paper across cs.AI + cs.LG + HF → 1 item/1 version/3 sightings; revision v1→v2 → new version, same item, first-publication date preserved.
- [x] Malformed response: malformed XML source fails in isolation; malformed entries rejected individually.
- [x] Retry: 503 retried with bounded backoff (3 attempts recorded); 429 Retry-After honored; permanent 404 not retried.
- [x] Cursor recovery: failed run keeps cursor `null`, next run recovers from the backfill window; a later-page failure persists completed pages but keeps the cursor.
- [x] Repeated collection persists the same canonical set (idempotent).
- [x] Exactly zero LLM calls (call-recording denying client asserted in tests and the CLI).
- [x] DB migrations tested on temporary databases (idempotent; foreign keys enforced).
- [x] Optional permitted free-source smoke check: arXiv (above).

## Evaluation results

Offline dataset `radar-eval-dev-v1` (30 development scenarios) and `npm run eval` are built: 24/24 deterministic and 2/2 mock-contract cases pass, 4 live-only cases `not_run` (see "Phase 5b"). **A mock proves wiring, not reasoning quality.** No live role quality has been measured (`not_run`): no relevance precision, grounding rate or rubric scores exist yet. Held-out split: 0 (independent QA). The independent QA gate: `not_run`. Release readiness: not ready.

## Cost and paid-call evidence

**Live smoke test only:** 14 dispatched OpenAI calls on 2026-12-23, about $0.0118 total (all reconciled; see the smoke-test table). No provider SDK installed. `liveEnabled=false` again after the test. Ledger rows exist only for the mock (synthetic prices, excluded from monthly spend). Monthly cap $20 (20,000,000 micros) configured and validated against hard limits. Application-side caps are conservative estimates, not a provider-invoice guarantee.

## Known defects, assumptions and open issues

1. **arXiv volume vs `maxItems`.** cs.AI exceeded 400 updated entries in the initial 7-day backfill (truncation recorded). User decision 2026-12-22: expected to subside once the radar has history, so no change. Steady-state windows are 72 h (24 h + 48 h overlap). Truncation now shows as `degraded` in health, so a recurrence is visible.
2. The HF adapter's field mapping is an assumption (see the conflict note). `paper.publishedAt` is stored as first-publication date only for HF-first items. Once an arXiv sighting arrives, arXiv's v1 date wins.
3. Prefilter keywords are deliberately broad (e.g. `benchmark`, `production`), so recall beats precision before the Phase 2 Scout. Tune after real feedback.
4. Undated RSS items are kept and noted, not dropped. Phase 2 must label them in reports.
5. Retention for operational records exists since Phase 5c (`radar retention`, dry run by default); it is run by hand.
6. Windows are UTC-based. Europe/Prague slot boundaries and DST arrive with the scheduler (Phase 2/5).
7. The repository is `git init`-ed but nothing is committed (no instruction to commit).
8. **Feed relevance filtering** (user spec 2026-12-23, replaces the AND rule chosen earlier the same day). Rules are deterministic (no LLM) and live in `src/collectors/feed-filter.ts`. An accepted category admits an item. Otherwise, including uncategorized items, a keyword in the title or description admits it. Otherwise it is rejected. Categories are compared after normalization (lowercase, `&` → `and`, trim, collapse whitespace) and `categoryAliases` (one level; self-maps, chains and duplicates rejected by config validation). `maxItems` is applied after relevance and window filtering, newest first. Each in-window item's decision and reason is stored in `feed_item_decisions` (migration 3). Every category seen is stored in `source_categories`. A previously unseen category outside `includeCategories` makes health `degraded` once; the first run only records the baseline. Live check 2026-12-23: 650 of 1,490 accepted (408 by category, 242 by keyword), 840 rejected, 190 uncategorized (50 accepted), 24 distinct categories, 8 items in window. User decision 2026-12-23: alias `Safety` → `Safety and Alignment`; no other category changes. With the alias, the 2026-12-22 snapshot gives 691 accepted (456 by category, 235 by keyword) and 799 rejected.
9. HTML health baselines need 3 healthy/empty runs before the "fewer links than usual" and "dates stopped extracting" checks activate. Until then, only the fixed floor (`minIndexLinks`, default 3) and the parse-share checks apply.
10. Dates parsed from human text ("Published July 8th, 2026") are stored as UTC midnight: day precision, not time precision.
11. Links whose article page failed 3 times are no longer retried automatically. They stay `failed` in `source_index_links`.
12. (Closed 2026-12-25) Overages and uncertain reservations are handled with `radar budget` or the Budget page of `radar ui` (see "Phase 5c addendum").
13. (Phase 2, updated 5c) The scheduler exists (`radar schedule`) but every workflow stays disabled, so runs are manual. Catch-up runs only the latest missed slot, by design: a missed day's candidates are offered on a later run only if first seen after that run's previous slot.
14. (Phase 2) The mock Scout/Fact Checker are heuristics. Their "summaries" are the abstract's first sentence and their scores are keyword-based; reports made with them carry a synthetic banner.
15. (Phase 2) No user feedback command (`useful` / `irrelevant` / ...) yet; the spec stores feedback for later calibration only.
16. (Phase 2) To run live again: copy `config/models.example.json` to `config/models.json`, fill model ids and prices from OpenAI's official pricing page (with `sourceUrl`, `verifiedAt`), set `liveEnabled: true`, set `OPENAI_API_KEY`, then run `daily-pulse --llm openai --max-cost 0.05`.
17. (Smoke test) Many real candidates are `unrankable`: the Scout honestly returns `null` for novelty/evidence on thin abstracts, so known weight falls below 63%. Correct fail-closed behaviour; review after a week of data.
18. (Smoke test) An old paper with a new revision (first published 2026-05-07, revised 2026-12-22) is labelled "New" because the radar first saw it today. A "revised" label for old first-publication dates may be clearer. Not changed.
19. (Smoke test) The first live run hits arXiv's `maxItems` 400 (sources `degraded`) and 620 candidates over the daily cap. This is the expected backfill effect (open issue 1).
20. (Phase 3) arXiv's HTML layout was probed live once (2612.34363, 2026-12-23: 29 sections, 85 paragraphs, `full_text`). It may change; a drop in extraction counts degrades access to `partial_text` / `abstract_only` (visible in the report) rather than failing silently. No health check exists yet for the HTML layout itself.
21. (Phase 3) Papers without arXiv HTML (older or LaTeX-failing papers) get only an abstract-only note; there is no PDF extraction.
22. (Phase 3) Mock lessons are extractive (~490 words) and use claim text verbatim; the 1,400–2,000-word target can only be evaluated with a live model.
23. (Phase 3) No scheduler: the deep dive runs manually like the pulse (open issue 13). It depends on Daily Pulse scores; without them it reports `no_suitable_paper`.
24. (Phase 3) The robots-check cache lives in one process only. A disallow is stored per paper, so a later policy change needs `--force` plus a cleared `paper_texts` row to retry.
25. (Sources, 2026-12-24) The researcher watchlist (PROJECT_SPEC "optional daily researcher watchlist") was listed as "not implemented, later phases" in Phase 1 without a user decision; that was a gap. It was added on 2026-12-24 when the user asked: 6 feeds verified live, 2 people `unavailable`. Watchlist feeds have no category/keyword filter: everything in window goes to the prefilter and Scout, which rank relevance. Fixture runs serve one synthetic "quiet" feed (one 2025 entry) for all six, so they read `empty` offline.
26. (Sources, 2026-12-24) The Batch HTML adapter was added at the user's request. The HTML link extractor now falls back to the anchor's `aria-label`, then `title`, when a link has no text (empty overlay links are common in card layouts); the Batch index had 0/17 titled links without it. Harrison Chase: covered by the whole LangChain blog (`langchain-blog`, user decision 2026-12-24). HTML health now also counts a link as parsed when its own article page supplied the title/date in that run: LangChain cards keep titles outside the link, which made health report a false `structure_changed` (1/18). A broken article template is still flagged (test), and a collapsed link count still trips `minIndexLinks`.
27. (Dedupe, fixed 2026-12-24) **Aggregator-before-arXiv created a second version of the same paper.** WebsiteBench (2612.39766) was scored twice in the 2026-12-24 Daily Pulse. Cause: sources run concurrently, Hugging Face finished before arXiv's paged requests, and an HF sighting (no arXiv version number) created an `unversioned:<hash>` placeholder; arXiv's `v1` then did not match it and became a second version (identical content hash, 27 s later). The fixture test passed only because arXiv came first there. Live scale: 17 items had both a placeholder and a numbered version (11 identical, 6 with differing HF/arXiv abstract text); 156 HF-only placeholders were waiting to split. Fix: `Repository.persistRecord` now promotes the placeholder to the numbered arXiv version (arXiv metadata authoritative; the prefilter re-runs when the text changed). Migration 7 merged the 17 existing cases into their numbered version (earlier first-seen time kept, sightings and topics moved, the numbered version's own score kept, placeholder scores/evidence dropped; placeholders with claims, report items or paper text are never rewritten). Live DB after migration: 1,928 versions (−17), 0 duplicated items, 2,418 sightings (none lost), scores 24 → 22, claims unchanged (111), 0 foreign-key violations. Backup taken first: `data/backups/radar-before-migration-7-2026-12-24.db` (git-ignored). Impact: the published Daily Pulse listed WebsiteBench once; the duplicate cost one ranking slot and Scout output tokens only.
28. (Config, 2026-12-24) `config/topics.json` was changed by the user at 2026-12-24 23:15 (confirmed: the new priorities are intended): `llm-evaluation` is now priority `critical`. The prefilter ranking test hard-coded the old order (`agentic-ai` first); it now asserts the ranking rule (priority, then weight) instead of a specific topic. No other code change.

29. (Phase 4) OpenReview (venue status) is not integrated, so Saturday has no submission/acceptance signal. See Phase 4 decision 1. Weekly sources are collected only by the Saturday run: a skipped Saturday means their items arrive a week late (the 48 h overlap and 14-day first backfill bound the gap; Latent Space's feed depth is 20 posts).
30. (Phase 4) Migration 9 was applied to the live DB on 2026-12-25 after a backup (`data/backups/radar-before-migration-9-2026-12-25.db`, git-ignored).
31. (Phase 4) The mock Trend Analyst groups items by first topic and quotes first excerpt sentences; its themes are placeholders. Theme quality, counterevidence judgement and the 1,300–2,000-word target can only be judged on a live run.
32. (Phase 4) Daily runs are manual and not every day. Saturday's coverage notes show the collection-day gaps, but missed days' papers may stay unscored beyond the 2 Saturday Scout batches (counted and warned in the report).

## Proposed next phase (not implemented)

Phase 5 offline work (5a, 5b, 5c) is built. What remains needs a decision or paid calls (migration 11 is applied to `data/radar.db`): (3) an opt-in live evaluation mode for the 4 live-only cases, with its own budget; (4) the human claim audit and the independent QA held-out split, both required before unattended paid mode; (5) enabling the schedule (`enabled` per workflow + `liveEnabled`), per docs/DEPLOYMENT.md. History of this plan: (5b) evaluation dataset (20-30 development scenarios covering every EVALUATION failure mode, frozen fixtures, expected outcomes) and a TypeScript runner `npm run eval` with JSON and Markdown results, offline only; (5c) scheduler runner (single process, timezone slots, restart, catch-up of the last missed slot only, lease-protected), retention rules (raw cache, old revisions; provenance kept), an operations summary of runs and failures, and deployment documentation. A first live Sunday Lab (`sunday-lab --llm openai --max-cost 0.05`, after a published Saturday report) costs at most $0.0065 with gpt-6-luna at the full caps (24,000 in × $0.10/M + 8,200 out × $0.50/M). Migration 10 was applied to `data/radar.db` on 2026-12-25 after a backup (`data/backups/radar-before-migration-10-2026-12-25.db`). 5b (dataset and `npm run eval`) is built; remaining: 5c, an opt-in live evaluation mode, and the independent QA held-out split.


Optional before Phase 4 (each needs approval): (0) Confirm the brief-v2 caveat fix live on tomorrow's scheduled-time Daily Pulse (about $0.006). (a) Educator prompt v3: answers as complete sentences, and keep every number's scope (model pair, bandwidth, condition) as stated in the cited claim. Those were the r4 omission causes; it cannot be judged with the mock. (b) A live Daily Pulse on fact-checker-v5. Note: the latest revision of the 2026-12-23 slot is r4 (`partial`); r3 (`published`) remains on disk as `reports/deep-dives/2026-12-23.r3.md`.

Phase 4 remaining (each needs approval): (1) OpenReview adapter (design decision: which venues, which statuses); (2) a first live Saturday run (`weekly-intelligence --llm openai --max-cost 0.10`). With gpt-6-luna the plan is 2–4 calls; the worst case at the full token caps is $0.013 (70,000 in × $0.10/M + 12,000 out × $0.50/M); the expected cost is lower. Best after a week of daily runs so the baseline exists (2026-12-26 has none). Phase 5a (Sunday Lab) is now built and consumes `lab_candidates`.

### First push (2026-12-27, user: "yes, do it")

GITHUB_HOSTING "First push" steps 1-3 done: `hosting:prepare --out D:/Projects/radar-hosting` (38 report files, 24 site-data files, database as state sequence 1; content config `hosting.mode` hosted, `liveEnabled` false, curriculum included); code commit `9eb0d7d620be69cd450513a18038940a62a59c3b` pushed to `mvankovyc/radar` main; `mvankovyc/content` main `3da5d7b` and state `4eef78b` pushed. All three were empty before. Steps 4-7 (repository secret and variables, Pages, phone token, first trial runs) are user actions in GitHub; the PC stays in `local` mode.


Pages build failed (run 52094243297, typecheck: `Cannot find module ../data/db.ts`): the `.gitignore` rules `data/` and `reports/` also matched `app/src/data/` and `app/e2e/site-data/reports/` (7 files never committed). Fixed: rules anchored to `/data/` and `/reports/` (commit `f3fb1fc`). A fresh Windows clone then failed the app sync tests: `core.autocrlf` turned the hashed site-data files into CRLF. Fixed: `.gitattributes` (`* text=auto eol=lf`) in radar, the content template and `mvankovyc/content` (radar `697336849de9901126ed98807a060cf79745cbb6`, content main `67205ea`). Fresh clone: app typecheck clean, app tests 3/3; e2e 2/2 locally. `RADAR_REF` must now be `697336849de9901126ed98807a060cf79745cbb6`.

### GitHub schedules switched on (2026-12-27, user: "I want to switch on the scheduler in GitHub")

After Source health and Daily Pulse `trial` passed in `mvankovyc/content` (user report). **Spec conflict recorded:** IMPLEMENTATION_PLAN Phase 5 and GITHUB_HOSTING require a human audit and live quality evidence before unattended paid runs; neither exists (eval release readiness "not ready"). The user, as owner, decided to enable the schedules anyway; every code limit stays in force (per-run caps, $20 monthly cap, overage halt, `--max-cost` only lowers). Changes: `daily.yml` 06:00 UTC, `wednesday.yml` 06:30 UTC Wed, `saturday.yml` 07:00 UTC Sat, `sunday.yml` 07:00 UTC Sun, uncommented; `mode: ${{ inputs.mode || 'live' }}` (a scheduled start has no inputs; manual runs keep the `trial` default); `budget.liveEnabled` true in `mvankovyc/content` only (the PC stays false and in `local` mode). Same workflow changes in `hosting/content-template`; GITHUB_HOSTING updated. Worst case if every run used its full cap: daily $0.15 x 31 + Wednesday $1.00 x 5 + Saturday $1.25 x 5 + Sunday $0.50 x 5 = $18.90 a month, under the $20 cap; measured live runs so far cost $0.003-0.05 each.
