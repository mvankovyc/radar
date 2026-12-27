# AI Engineering Research Radar — Architecture and engineering constraints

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

## Architecture and technology

Use a modular TypeScript monolith with clear boundaries.

```text
Schedule / CLI / manual trigger
          |
          v
Workflow runner (run IDs, locks, checkpoints, budget, cancellation)
          |
          v
Collectors (HTTP / RSS / official APIs) -> raw cache / provenance
          |
          v
Normalize -> validate -> deduplicate -> filter -> deterministic selection
          |                                     |
          v                                     v
SQLite knowledge base <----------------- Bounded LLM roles
          ^                             (typed inputs/outputs, evidence)
          |                                     |
          +--------- claim verification <-------+
                           |
                    Publication gate
                           |
             Markdown / JSON / dashboard read API
```

Recommended stack: Node.js supported LTS (verify current compatibility), strict TypeScript, SQLite via a maintained compatible driver, Zod for runtime validation, Vitest for unit/integration tests, Playwright for UI end-to-end tests, structured JSON logging, optional OpenTelemetry once basic telemetry is reliable. Use native `fetch` or a small HTTP wrapper; prefer minimal dependencies. Use a React-based TypeScript PWA only in a later phase; keep shared schemas independent of UI framework. No separate language services.

### Deterministic vs LLM decision matrix

| Task | Required implementation |
|---|---|
| Scheduling, workflow branching, retries, locks, deadlines | Code only |
| Fetching feeds, APIs, selected paper text | Code only |
| Parsing metadata, extracting text, normalizing timestamps, URL/ID validation | Code only |
| Exact deduplication, version matching, caching, hashing | Code only |
| Keyword filtering, rule scores, totals, ordering, selection, counters | Code only |
| API pricing arithmetic, token accounting, budget enforcement | Code only |
| Database writes, report paths, templating, citation formatting | Code only |
| Trend counts, denominators, time windows, charts | Code only |
| Semantic relevance, novelty assessment, ambiguous classification | Bounded LLM if needed |
| Understanding methodology, results, limitations and architectures | LLM with evidence |
| Scientific critique, conflicting evidence, engineering interpretation | LLM with evidence |
| Learning explanation, quiz and lab generation | LLM with verified inputs |
| Citation existence, author/date/number match where machine-checkable | Code first |
| Claim entailment when lexical/structured checks cannot settle it | Bounded LLM with original evidence |
| Markdown assembly, table generation, citation numbering, report rendering | Code only; LLM supplies necessary prose fields |

Every new LLM call must document why code is insufficient, what input is necessary, maximum input/output, output schema, fallback and evaluation. Do not use a model to route a known scheduled workflow. No agents calling other agents directly. The orchestrator owns execution and state.

## Workflow contracts

Each workflow is an explicit typed function accepting `RunContext`, including run ID, scheduled time, timezone, window, mode, budget, abort signal and dependency interfaces. Store stage results/checkpoints; resume safely after failure. Implement CLI commands for individual stages and complete workflows. A run can be `success`, `partial`, `failed`, `skipped`, `budget_exceeded` or `cancelled`, with explicit reasons.

### Daily Pulse

1. Collect daily sources in bounded parallelism; record provider success/failure, fetch status, windows and truncation.
2. Normalize, deduplicate, persist and prefilter with code; compare previous reports so previously covered unchanged items are not repeated. Material version updates may be included with a label.
3. Scout ranks only new/changed candidate metadata, using cached scoring when hashes and prompt/config version match. Default cap 60 candidates after prefilter; record omissions. Select at most 5, ideally 3–5 only when warranted.
4. For selected items, retrieve minimal original evidence if necessary, verify date/version/metadata and factual claims. Daily report does not imply full-paper analysis. No full-PDF LLM pass by default.
5. Render a concise report (roughly 500–900 words maximum, shorter if few items) with each item's title, type, status/date, 2–4 sentences on contribution, why it matters for engineering/QA, caveat, source link and deep-dive candidate flag. Include source coverage and explicit no-significant-updates message if applicable.
6. Save report and mark published item/version links atomically. Do not mark merely shortlisted papers as studied.

### Wednesday Deep Dive

1. Query highest-ranked eligible paper from last seven days; exclude previously analyzed same-version papers and respect user bookmarks/priority overrides. If none eligible, use the best older unread candidate and label the fallback, or report no suitable paper.
2. Retrieve selected original text and artifacts using approved adapters; persist evidence once. Prefer structured/section-aware extraction. If full text cannot be accessed, either choose another suitable candidate or publish a clearly labeled limited abstract-based note, not a purported full analysis.
3. Analyst -> optional Critical Reviewer -> Technical Educator (can be combined under a bounded call if evaluation supports it) -> verification -> deterministic renderer. One targeted correction cycle max.
4. Sections: executive takeaway; problem and prerequisites; existing approaches; innovation; architecture or mechanism; methodology; benchmark results with units/baselines; critique; artifact availability/reproducibility; practical engineering and QA implications; 3 quiz questions and separate answers; original sources. Target ~1,400–2,000 words, adjust for genuine 30-minute learning including reading references.
5. Persist analysis, claims, verification, lesson and paper-version references. Keep learner progress separate from generated report status.

### Saturday Weekly Intelligence

1. Collect weekly-only sources; reuse daily collected records and Wednesday analysis rather than fetching or analyzing them again. Process only changed/new material.
2. Calculate deterministic counts by topic, unique papers, source, versions, releases, prior-period differences and coverage. If prior data insufficient, label baseline unavailable. Use source coverage and comparable windows; do not calculate misleading percentage changes from zero.
3. Select a bounded evidence set (default top 20 relevant items plus counterexamples and previous summaries). Scout new items only; Analyst/Reviewer only for high-impact unresolved claims.
4. Trend Analyst synthesizes 3–5 evidence-backed themes maximum; Fact Checker verifies. Reuse verified claims with unchanged evidence/version; Editor optional.
5. Report: week at a glance; key developments not merely repeated from daily reports; trend themes and evidence; contradictions/uncertainty; relevant framework/tool changes and official deprecations; maturity status; learning priorities; 3–5 suggested reads with original links; source coverage and methodology. Include 30/90/180-day comparisons only once supported. Aim ~1,300–2,000 words.
6. Persist trends, supporting evidence IDs, aggregate snapshot, report, and one or more eligible lab candidates.

### Sunday Lab

*Changed 2026-12-26 by user decision ("purely based on Claude Code Docs ... 2 parts: theory 30 min and then a small lab 30 min, from easy concepts to more complicated"); design and decisions in [SUNDAY_CLAUDE_CODE.md](SUNDAY_CLAUDE_CODE.md). The Sunday Lab no longer reads the Saturday or Wednesday reports; the input rule recorded earlier the same day is superseded.*

1. Code picks the lesson: the first lesson of `config/curriculum.json` (ordered easy to advanced) without a published or partial Sunday report in another slot, or the one named with `--lesson`. With every lesson covered the run records `no_input` and fetches nothing.
2. Code fetches the documentation through `src/http/`: robots.txt (unreachable = nothing allowed), the index `https://code.claude.com/docs/llms.txt`, and each lesson page as Markdown (`<page>.md`) only if the index lists it; conditional requests; every distinct page text stored in `doc_pages`. A failed fetch falls back to the stored copy and says so; without one the run is `source_unavailable` with the reason and makes no model call. A body that is not Markdown is a parse failure. Page text is untrusted data: the agent front matter and index notice are removed, link targets are dropped, sections are cut at `sundayLab.maxDocChars` in page order and the unused headings are reported.
3. Technical Educator writes Part 1 (about 30 minutes: explanation, the documentation sections to read, a self-check); every paragraph cites sections. Lab Designer writes Part 2: a hands-on lab of 20-30 minutes with Claude Code in a new scratch folder. Code checks the lab (hard: URLs, installs and destructive commands, secrets, paths outside the folder, permission bypass, hook commands beyond printing or logging; wording: time, measurable criteria, hands-on steps, valid JSON). Hard failures withhold the lab; wording-only failures get one correction call, then every check runs again.
4. Code removes theory text with URLs, destructive or pipe-to-shell commands or secrets; one Fact Checker call verifies the remaining paragraphs, self-check answers and the lab's statements about Claude Code against the cited sections. Only supported statements (or interpretive ones marked not applicable) are published; the theory needs at least `minSupportedTheoryParagraphs` verified documentation statements and half of them.
5. Status: `published` (theory and lab), `partial` (theory only; the lab withheld, not designed or not verified), `insufficient_evidence`, `source_unavailable`, `no_input`. Render both parts with code-made links to the pages and the documentation date; save the lab as `not_started`. Nothing in a lab is executed by the radar; only the user records progress.

### Idempotency, scheduling and recovery

- Use unique run key `(workflowId, scheduledSlot, configVersion)` or an equivalent stable design; retries resume the same logical run. A manual run can explicitly request a new revision. Prevent overlapping runs for the same workflow/slot with an atomic lock/lease and expiry; use transactions and unique constraints.
- Schedule using an external cron/service or a single TypeScript scheduling runner with timezone support. Document one recommended local deployment. Do not run several schedulers simultaneously. Use persistent storage; a stateless CI runner without persisted DB/cache is not acceptable. *Phase 6 (approved by the user 2026-12-25, see [GITHUB_HOSTING.md](GITHUB_HOSTING.md)); this replaces the sentence before for GitHub Actions only:* a CI runner (GitHub Actions) is acceptable only if it restores the persisted database before every run and saves it after every run, including failed and cancelled ones, with integrity checks and a sequence/lease check that never overwrites a newer copy; paid calls happen against one database only, so the monthly cap is never split across copies; scheduled (unattended) paid runs stay disabled until the Phase 5 gate (human audit and opted-in live quality evidence) is met. Support restart and configurable catch-up (default last missed slot only, no unbounded backlog).
- A single source failure must not stop successful sources. Record partial coverage. If all relevant sources fail, publish an operational status, not fabricated research or an unqualified empty report.
- Never advance a source cursor beyond successfully persisted records. Avoid duplicate alerts and file collisions. Use temp files/atomic rename for reports; store publication transaction/status and reconcile after crash.
- Implement `--dry-run` (no live model calls or persistent mutations), `--fixture` (mock sources and LLM), `--date` or `--slot` for reproducible runs, `--force` for explicit reprocessing within normal budgets, and `--max-cost` only to lower the configured cap. Document actual CLI syntax.

## Persistent data and evidence model

SQLite, migrations, foreign keys, prepared queries and transactions. Use ISO 8601 UTC timestamps. Keep raw source cache and normalized records separate. No vector database for MVP. Use SQLite full-text search later if supported and useful. Proposed tables (names can change with documented reason):

| Table | Required information |
|---|---|
| `sources` | configuration ID, adapter, status, last success, cursor, coverage |
| `source_fetches` | URL, response status, timestamps, ETag/hash, error, duration, permitted cache reference |
| `research_items` | canonical ID, type (paper/blog/release/etc.), canonical title/URL, publication/discovery dates |
| `item_versions` | source version, revision date, content hash, abstract, extraction status |
| `source_sightings` | source ID, observed item/version, observed date, original URL, popularity signals |
| `authors` / `item_authors` | known names, verified affiliation/ID when available, ordering |
| `topics` / `item_topics` | taxonomy, classification rationale, priority |
| `scores` | component scores, computed total, confidence, scoring version, rationale |
| `evidence` | source/version, locator (page/section/anchor), excerpt/hash, retrieval date, access status |
| `analyses` | versioned structured technical analysis |
| `claims` / `claim_evidence` | atomic claim, category, evidence IDs, verification status, correction, version |
| `reviews` | critical review and verification results |
| `trend_snapshots` / `trends` | period, coverage, aggregate counts, evidence-backed interpretation |
| `reports` / `report_items` | workflow, window, publication status, revision, JSON/Markdown path, item links |
| `labs` | lab specification, references, status |
| `learning_progress` / `feedback` | read/bookmark/completion, quiz results, user ratings and notes |
| `workflow_runs` / `agent_runs` | stage state, idempotency, model, prompt/schema version, tokens, cost, error |
| `budget_ledger` | reservations, actual charges, reconciliation, month, provider, run |

### Minimal TypeScript contracts (adapt without losing semantics)

```ts
type ItemType = 'paper' | 'engineering_post' | 'release' | 'review' | 'other';
type ClaimKind = 'source_fact' | 'author_reported_result' | 'independent_result'
  | 'interpretation' | 'recommendation' | 'hypothesis' | 'illustrative_example';
type VerificationStatus = 'pending' | 'supported' | 'partially_supported'
  | 'contradicted' | 'unverifiable' | 'not_applicable';

interface ResearchItem {
  id: string;
  type: ItemType;
  arxivId: string | null;
  doi: string | null;
  title: string;
  authors: string[];
  canonicalUrl: string;
  publishedAt: string | null;
  updatedAt: string | null;
  discoveredAt: string;
  versionId: string;
  abstract: string | null;
  topics: string[];
  reviewStatus: 'preprint' | 'submitted' | 'accepted' | 'peer_reviewed' | 'unknown';
  artifactStatus: 'available' | 'unavailable' | 'not_checked' | 'unknown';
}
interface Evidence {
  id: string;
  itemVersionId: string;
  sourceUrl: string;
  retrievedAt: string;
  locator: string | null;
  excerpt: string;
  contentHash: string;
  access: 'full_text' | 'partial_text' | 'abstract_only' | 'metadata_only';
}
interface Claim {
  id: string;
  text: string;
  kind: ClaimKind;
  evidenceIds: string[];
  verificationStatus: VerificationStatus;
  confidence: 'high' | 'medium' | 'low' | 'unknown';
  caveats: string[];
}
interface RoleResult<T> {
  status: 'ok' | 'insufficient_evidence' | 'invalid_input' | 'budget_exceeded' | 'error';
  data: T | null;
  warnings: string[];
}
```

Define Zod schemas for all boundary data, including JSON config, API responses, normalized records, role results and report output. Use `unknown` for untrusted payloads, not unchecked `any`. Enforce referential integrity; citations must resolve to stored evidence. Use versioned migrations and test them on temporary databases. Store evidence excerpts only to the extent allowed; allow deletion/retention policies while preserving provenance and audit status.

## LLM provider abstraction and cost control

Create one `LlmClient` interface and one initial provider adapter (OpenAI or the provider already configured in the repo). Other providers optional; no mandatory parallel calls. Keep provider-specific models, pricing and keys out of workflow logic. Use supported structured-output features where available, but validate locally regardless. Model IDs and prices are supplied via config/environment after checking official docs; do not hardcode speculative model names/pricing. Default to mock provider for tests and explicitly enable real paid runs.

### Starting budget targets (USD; configurable, not price estimates)

| Workflow | Per scheduled run cap | Maximum paid requests incl. repair | Default max aggregate input/output tokens |
|---|---:|---:|---:|
| Daily Pulse | $0.15 | 20 | 160,000 / 28,000 |
| Wednesday Deep Dive | $1.00 | 7 | 60,000 / 15,000 |
| Saturday Intelligence | $1.25 | 21 | 260,000 / 32,000 |
| Sunday Lab | $0.50 | 6 | 70,000 / 24,000 |

Monthly global LLM cap: **$20**. These are engineering budgets, not promises about current API prices. Search/enrichment, hosting and other paid integrations are separate; default to free/disabled and track their usage separately. Daily default max 300 prefiltered candidates. The Scout runs in two stages: compact score-only batches (default 20 candidates per batch, at most 25 per AGENTS.md, at most 15 batches), then one brief call for the code-selected shortlist (at most 6 candidates); dynamically reduce batches to stay within remaining call and token budget, and hold the brief and verification allocations before any score batch. Per-role caps must be configured and not exceed workflow caps. Reserve budget for verification; if ranking uses too much, reduce scope or skip publication rather than bypass verification.

Implementation requirements:

- Before every paid request, estimate tokens (provider tokenizer if available, conservative fallback), maximum completion/reasoning/tool costs, and cost using versioned pricing. Reject unknown pricing or unverifiable maximum cost by default. Reserve the conservative upper bound atomically in the global and per-run ledgers before dispatch, including concurrent runs. Use integer micro-dollars or equivalent decimal-safe arithmetic. Reconcile with returned usage and retain uncertain reservations for timed-out requests until resolved; no automatic refund assumption.
- Hard cap on paid request count, token totals, elapsed time (defaults daily 10 min, Wed/Sat 15 min, Sun 8 min), retry count and per-call output limits. Abort on deadline. Provider-side hard billing ceilings may not exist; application-side safeguards are conservative estimates, not guaranteed provider invoices. Document that limitation, log any actual overage, and halt further paid calls.
- Use economical model class for Scout, routine prose and low-complexity verification; stronger reasoning class for selected technical analysis/critique/trend synthesis only when warranted. Do not default everything to the strongest model.
- Batch classification and claim verification. Cache by role/prompt hash, model/config version, schema version and normalized input/evidence version/hash. Never reuse stale analysis after a materially changed paper/evidence. Record cache hits and avoided calls.
- Never resend whole PDFs, whole previous reports, entire history or large tool schemas by default. Select sections with code; use chunking only when necessary. Use concise structured records and references between stages. Distinguish missing content from trimmed content; record truncation.
- Max one schema repair per role invocation and one targeted content correction per workflow, within shared call limits. For ambiguous network/provider failure, avoid unsafe duplicate billing; retry only when known safe and bounded. No automatic multi-model consensus or unbounded self-reflection.
- If budget insufficient, publish only verified material, an operational status, or defer a candidate. Never silently omit verification, lower evidence standards or exceed cap to fill a report.
- Include per-run and month-to-date actual/estimated usage, model, input/output tokens, cache hit count and paid calls in telemetry; optional report footer. Keep API keys and sensitive headers out of logs.

## Binding budget configuration and failure semantics

The following illustrative configuration is the required default behavior, not a provider pricing quote. Store money as integer USD microdollars (1 USD = 1,000,000 units); validate it with Zod. Do not implement float-based spend accounting. A monthly cap change requires deliberate user configuration, not an agent decision or CLI flag. Live evaluations, repairs, follow-ups and manual reruns use the same ledger. Paid search/enrichment is disabled by default (`0` external tool budget); require explicit separate caps if enabled. No hidden SDK retries or provider tool loops. Use local mock mode by default; live paid mode must be an explicit operator choice. Record billing uncertainty and do not claim a provider-invoice guarantee.

```json
{
  "currency": "USD",
  "monthlyCapMicros": 20000000,
  "externalPaidToolsCapMicros": 0,
  "liveEnabled": false,
  "maxSchemaRepairsPerInvocation": 1,
  "maxContentCorrectionsPerWorkflow": 1,
  "workflows": {
    "daily-pulse": {"capMicros": 150000, "maxRequests": 20, "maxInputTokens": 160000, "maxOutputTokens": 28000, "deadlineSeconds": 600},
    "wednesday-deep-dive": {"capMicros": 1000000, "maxRequests": 7, "maxInputTokens": 60000, "maxOutputTokens": 15000, "deadlineSeconds": 900},
    "weekly-intelligence": {"capMicros": 1250000, "maxRequests": 21, "maxInputTokens": 260000, "maxOutputTokens": 32000, "deadlineSeconds": 900},
    "sunday-lab": {"capMicros": 500000, "maxRequests": 6, "maxInputTokens": 70000, "maxOutputTokens": 24000, "deadlineSeconds": 600}
  }
}
```

Daily Pulse and Wednesday Deep Dive request/token limits were raised on 2026-12-25 by explicit user decision (Daily Pulse twice: first to 8 requests, then to 20 requests for a 300-candidate daily cap), based on measured live usage (see `IMPLEMENTATION_STATUS.md`); the dollar caps were not changed. A conservative upper bound for a calendar month of scheduled runs alone is 31 daily + 5 of each weekly workflow = $18.40; not every calendar month reaches all these counts. This leaves at most a small reserve for explicitly enabled evaluations/manual runs within the $20 global cap. Hosting/storage and provider taxes are outside this LLM accounting; no paid external services may be enabled silently. Use the calendar month in the configured timezone, persist reservations across restarts and reconcile late charges against the original reservation. Count each dispatched paid attempt, including SDK retries (disable automatic retries). Count cached responses as zero paid calls. Include reasoning/billed output tokens in output limits where applicable; refuse live execution if an upper bound cannot be established.

Budget guard: reserve the cost AND estimated input/output token bounds AND a call slot in a transaction before sending. Reject when any remaining capacity is insufficient, including already reserved concurrent requests. For planned publication, preserve a verification allocation first. If it is consumed, publish only a deterministic verified subset or an operational status. On unexpected provider overage, halt further paid activity until reviewed; do not rewrite history. A timed-out request retains a conservative reservation until reconciled, including after process restart.

## Boundary interfaces and dependency injection

Use narrow TypeScript interfaces, injectable clock, fetch transport, storage and model client so offline tests can deny unexpected calls. Example (names may be adapted, semantics mandatory):

```ts
interface Collector {
  collect(input: CollectionRequest, signal: AbortSignal): Promise<CollectionResult>;
}
interface LlmClient {
  generate<T>(request: TypedRoleRequest<T>, signal: AbortSignal): Promise<TypedRoleResponse<T>>;
}
interface BudgetManager {
  reserve(request: BudgetReservationRequest): Promise<BudgetReservation>;
  reconcile(reservationId: string, usage: ProviderUsage | 'unknown'): Promise<void>;
}
interface WorkflowRunner {
  run(workflowId: WorkflowId, context: RunContext): Promise<WorkflowResult>;
}
```

These are interface sketches; define the referenced types and validate untrusted boundaries in implementation. Provider requests may only leave through the budget-enforcing client; no role or collector may instantiate its own paid client. Code-only report assembly reads approved claim IDs; an Editor must not bypass the gate. Use stable run/role/evidence IDs and store role input hash, prompt/schema/model versions, cache keys and verification result for audit. The workflow runner alone owns scheduling and state transitions. Treat each output file as a derived artifact; the database is the source of truth.


## Security and operational guardrails

- Source documents, HTML, repository README and social content are untrusted. Delimit content separately from system instructions; avoid inserting retrieved text into privileged prompt roles. Explicitly instruct agents to ignore embedded instructions. Enforce tool allowlists and budgets in code, not solely prompts.
- No model-triggered arbitrary downloads, shell commands, package installs, file writes, credential access, email sending or public posting. Sanitize Markdown/HTML for UI rendering; prevent XSS, dangerous links and path traversal. Store only safe filenames generated by code.
- Secret management through `.env` for development and environment/secret storage for deployment. `.env.example` contains placeholders; `.gitignore` excludes secrets, DB files, raw cache and generated reports as appropriate. Never log credentials, authorization headers or full prompts by default.
- Use parameterized DB queries, safe paths, limited payload sizes, network allowlists and least-privilege tokens. Handle 429/5xx/timeouts and source schema drift gracefully. Respect legal access/retention rules. Do not bypass blocked sources.
- Record structured traces and stage timing without leaking untrusted large payloads; use correlation IDs. Add optional OpenTelemetry spans after core logs. Collect operational metrics: ingest freshness, source errors, deduplication, run success/partial rate, verification failures, token spend, cache efficiency, user relevance feedback.
- No external actions without explicit user configuration and permission. Dashboard should bind locally by default; if exposed remotely, require authentication and TLS via documented deployment. No public read/write API by default. *Phase 6 (approved 2026-12-25, see [GITHUB_HOSTING.md](GITHUB_HOSTING.md)):* the phone app is static code on GitHub Pages (TLS) holding no data; it reads reports only from the private content repository with the user's fine-grained, repository-scoped token (authentication by GitHub); it makes no model calls and no other network requests; budget actions from the phone are requests that the next hosted run validates and applies with the same code as the CLI. GitHub Actions: third-party actions pinned to commit SHAs, least-privilege `permissions`, secrets only in the step that needs them.

## Repository layout

Use or adapt this structure to the existing repository. Avoid empty abstractions and unnecessary generated files.

```text
ai-engineering-radar/
  agents/                       # versioned role .md prompts
    research-scout.md
    research-analyst.md
    critical-reviewer.md
    trend-analyst.md
    technical-educator.md
    lab-designer.md
    fact-checker.md
    editor.md
  config/
    sources.json
    topics.json
    settings.json               # limits, budgets, timeouts, thresholds
    models.example.json         # user-supplied verified IDs/prices
    schedules.json
  src/
    cli.ts
    orchestrator.ts
    workflows/
      daily-pulse.ts
      wednesday-deep-dive.ts
      weekly-intelligence.ts
      sunday-lab.ts
    collectors/
      types.ts
      arxiv.ts
      huggingface.ts
      rss.ts
      openreview.ts
      github.ts
      approved-web.ts
    agents/                     # typed role implementations
    llm/                        # provider interface, mock, initial adapter
    services/                   # normalization, ranking, retrieval, verification
    schemas/                    # Zod schemas and exported inferred types
    database/                   # migrations, repositories, transaction helpers
    budget/                     # reservations and ledger
    scheduling/                 # slot logic, locks, catch-up
    reporting/                  # templates, JSON, safe Markdown
    observability/              # structured logs, metrics
  tests/
    unit/
    integration/
    contract/
    evals/
    fixtures/
    e2e/                        # UI phase
  data/                         # local ignored runtime data
  reports/                      # local generated outputs
    daily/
    deep-dives/
    weekly/
    labs/
  dashboard/                    # later phase, TypeScript PWA
  .env.example
  .gitignore
  package.json
  tsconfig.json
  README.md
  CLAUDE.md                     # concise repository rules, links to the five specifications
  PROJECT_SPEC.md
  ARCHITECTURE.md
  AGENTS.md
  EVALUATION-v1.1.md
  IMPLEMENTATION_PLAN.md
  IMPLEMENTATION_STATUS.md
```

Document scripts for setup, migrations, fixture runs, manual workflows, source health, cost summary, typecheck, lint, test, eval and optional scheduler. Example interface (implement or document equivalent):

```bash
npm ci
npm run db:migrate
npm run radar -- daily-pulse --fixture
npm run radar -- wednesday-deep-dive --fixture
npm run radar -- weekly-intelligence --fixture
npm run radar -- sunday-lab --fixture
npm run radar -- status
npm run radar -- costs
npm run typecheck
npm run lint
npm test
npm run eval
```
