# AI Engineering Research Radar — Implementation roadmap and acceptance criteria

**Status:** Normative implementation specification, v1.0  
**Audience:** Claude Code / implementation engineer  
**Implementation:** TypeScript only (application, workflows, scripts, tests and agent integration); Node.js, strict type checking. SQL, JSON and Markdown are permitted as supporting formats.  
**Default timezone:** `Europe/Prague` · **Report language:** English

### Companion documents and authority

Read all five files before coding. They form one contract; do not treat them as five independent projects.

| Document | Owns |
|---|---|
| [PROJECT_SPEC.md](PROJECT_SPEC.md) | Product scope, source policy, schedule, research taxonomy and required outputs |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Technical boundaries, persistence, execution, security and binding cost controls |
| [AGENTS.md](AGENTS.md) | Role prompts, typed input/output, allowed tools and workflow invocation limits |
| [EVALUATION-v1.1.md](EVALUATION-v1.1.md) | Publication gates, test suites, quality metrics and release criteria |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | Delivery order, acceptance tests and implementation status |

Safety, source integrity, budget and verification constraints apply across all documents. If requirements conflict, fail closed, use the stricter safety/budget limit and record the conflict in `IMPLEMENTATION_STATUS.md`; do not silently relax scope. The numeric limits in ARCHITECTURE.md are authoritative. All proposed defaults are configurable within approved hard limits. No external autonomous agent orchestration framework is required. Do not introduce one. Do not build infrastructure merely to satisfy a design diagram.

---

## Claude Code execution instructions and phase gates

1. Read the five specifications and inspect the repository. Create `IMPLEMENTATION_STATUS.md` before changing application code. Record assumptions, conflicts, current dependencies, proposed changes, commands and phase acceptance criteria. Verify official docs for selected dependencies and integration contracts when implementing them; no speculative API fields or prices.
2. Implement only Phase 1 initially; no paid requests, no LLM scaffolding that invokes a model, no UI. Build end-to-end fixture ingestion, persistence and CLI before moving on. Stop after phase acceptance report and wait for user direction to implement the next phase. Do not enable unattended jobs or paid services without explicit configuration/approval.
3. For each phase, add tests before or alongside implementation. Run typecheck, lint, tests and relevant offline evals. Record actual pass/fail/skip counts, fixture output paths, source integration status, known defects and scope deviations. Fix critical failures before advancement; if blocked by missing credentials, keep live integration disabled and document exactly what was mocked.
4. Keep modules small and replaceable. No broad refactors, additional providers, services, agents or dependencies without a justified need. Preserve existing project conventions. Keep docs and config defaults synchronized with the five specifications. Do not commit credentials or runtime data.

### Minimum phase test evidence

| Phase | Must demonstrate | Paid/live policy |
|---|---|---|
| 1 | At least two source fixtures with duplicate/version cases, malformed response, retry and cursor recovery; repeated collection persists same canonical set; exact zero LLM calls | Offline; optional permitted free source smoke check |
| 2 | Daily fixture with no items, relevant items, repeated items, unsupported claims, partial outage and budget exhaustion; all rendered citations resolve; mock call ceiling enforced | Paid smoke test only explicitly enabled, within shared ledger; otherwise marked not run |
| 3 | Full and abstract-only paper fixtures, reviewer correction, quiz alignment, unsupported benchmark blocked; cache invalidation for revision | Same approval and cap; do not claim reasoning quality from mocks |
| 4 | Duplicate repost, conflicting trends, missing prior history, source coverage changes and official deprecation vs rumor | Same approval and cap |
| 5 | Sunday safe lab, schedule restart/DST, concurrent budgets, timeout uncertainty, prompt injection, expanded eval dataset and documented live-quality status | Default offline; human audit and opted-in live quality evidence required before unattended paid mode |
| 6 | Responsive UI and accessibility, safe citations, search/filter, bookmarks/read state, fixture-only E2E and zero unexpected model calls | No new paid calls from browsing UI |

### Status file template

```markdown
# Implementation status
- Current phase:
- Specification version:
- Scope and decisions:
- Completed work / files changed:
- Source adapters (fixture / live-tested / disabled / unavailable):
- Test commands and observed pass/fail/skip counts:
- Evaluation results (sample sizes, offline vs live):
- Cost and paid-call evidence:
- Acceptance checklist and unmet criteria:
- Known defects, assumptions and blockers:
- Proposed next phase (not yet implemented):
```

All six phases are proposed milestones, not time guarantees. Build the dashboard only after the backend is reliable. The implementation is successful when it produces useful, verified learning reports within budget, not when it has the most agents or dependencies.


## Delivery phases and acceptance criteria

Complete phases in order unless repository constraints require a documented adjustment. Do not attempt to generate the full product in one untested change.

### Phase 1 — deterministic collection foundation

- Initialize strict TypeScript, config schemas, SQLite migrations, logger, CLI and mock fixtures.
- Implement arXiv and Hugging Face adapters only after verifying official contracts; if credentials/access unavailable, record it and use fixtures. Implement generic RSS adapter.
- Normalize, deduplicate, version, filter and persist research records with provenance.
- Acceptance: offline fixture run creates correct unique records; repeated run is idempotent; source failure is isolated; no LLM calls; DB migrations and tests pass. Document live integration status.

### Phase 2 — Daily Pulse MVP

- Implement mock and one real provider adapter, budget manager, Scout, minimal verification, deterministic Markdown/JSON templates and workflow runner.
- Add schedule/slot configuration and safe manual execution. Optional editor only if evaluation demonstrates need.
- Acceptance: complete fixture run generates a report with ≤5 relevant supported items, original source references, source coverage and costs; handles no items/partial sources; respects all caps; repeated unchanged items not reported again; tests pass. A live paid smoke test is optional and only with explicitly configured credentials/budget.

### Phase 3 — Wednesday Deep Dive

- Add selected-paper text extraction/evidence storage, Analyst, Critical Reviewer and educational explanation (combine roles if justified by evaluation). Add claim verification and targeted correction.
- Acceptance: fixture deep dive covers methodology/results/limitations, quiz and practical implications, distinguishes abstract-only access, includes original citations; unsupported claim blocked; no redundant paper ingestion or repeated analysis; within budget.

### Phase 4 — Saturday Intelligence

- Add weekly-only source adapters one at a time; Trend Analyst and historical aggregate snapshots; reuse existing findings.
- Acceptance: generates evidence-backed trends, comparable coverage metrics and explicit limited-history status; duplicate reposts do not inflate counts; no unsupported adoption/deprecation claims; within budget.

### Phase 5 — Sunday Lab, evaluation and production readiness

- Add Lab Designer; operational dashboards/log summaries, quality regression dataset, scheduler recovery, retention rules, documentation, optional container deployment.
- Acceptance: one feasible lab with measurable acceptance criteria; no third-party execution; all safety/cost regression cases pass; scheduling survives restart; logs and run statuses explain failures.

### Phase 6 — optional dashboard / PWA

*User direction 2026-12-25:* Phase 6 is a phone app hosted like Ерудит, with the radar running in GitHub Actions and the local CLI and `radar ui` kept alongside. Design and the order of work: [GITHUB_HOSTING.md](GITHUB_HOSTING.md) (pending approval). The acceptance below still applies; in addition, state persistence, the one-live-database rule and source re-verification from GitHub's servers must be tested.

- Add TypeScript UI and local authenticated API if needed; consume existing typed JSON/read APIs. Features: Today, Deep Dives, Trends, Library, Labs, Settings/Costs. Search by topic/date/author, bookmarks, read/completion status, quiz feedback, source/verification labels, cost view. User can adjust taxonomy, source enablement and schedules through validated settings (never exceed configured hard budget).
- Responsive mobile layout, accessibility, offline reading of already saved reports if useful; no automatic live ingestion from a client browser. Do not expose keys. Separate display examples from real records.
- Acceptance: Playwright tests for browsing, filtering, opening citations, progress persistence and mobile layout; no report data fabrication or unexpected paid calls; backend remains independently usable.

## Definition of done and implementation reporting

A phase is done only when the functionality runs, schemas and migration changes are documented, relevant tests pass, actual commands are recorded, and known limitations are explicitly identified. At completion, provide:

- setup and run instructions, including exact env variables and how to configure verified provider pricing/model IDs;
- architecture overview and explicit list of which tasks do and do not use LLMs;
- source integration status (implemented / mocked / unavailable / live-tested) and coverage limitations;
- configured limits, actual observed token/cost metrics when available, and explanation of how enforcement works;
- test/evaluation results, unresolved defects and decisions made without user input;
- example generated reports from fixtures clearly labeled as synthetic;
- next phase recommendations, with optional additions distinguished from requirements.

**Start with Phase 1 only. After reporting its actual acceptance results and blockers, proceed to Phase 2 only on user direction.** Build a usable, low-cost Daily Pulse with real persistence and offline tests before adding deeper agent roles. Keep the four workflow interfaces and shared data model extensible, but do not build unnecessary infrastructure in anticipation of hypothetical scale. The project succeeds by producing useful, evidence-based learning material reliably, not by maximizing the number of agents or LLM calls.
