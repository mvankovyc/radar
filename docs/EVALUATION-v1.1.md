# AI Engineering Research Radar — Evaluation, testing and publication quality

**Status:** Normative implementation specification, v1.1 (proposed revision)  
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

## Verification and publication quality gates

Separate factual validation from stylistic rendering. Every substantive factual assertion in a published report must map to a claim and supporting evidence. Code assembles citations from actual stored evidence, not from hallucinated URL strings. Source links must be human-readable in Markdown and structured in JSON.

Pipeline:

1. Validate schemas, known IDs and evidence references; verify publication dates, authors, URLs, source retrieval status and extracted numbers/units where deterministic comparison is possible.
2. Verify remaining semantic claims against relevant original excerpts with bounded Fact Checker calls. Same-model verification is not independent scientific peer review; treat it as an error-reduction mechanism, not proof.
3. Block unsupported or contradicted material claims. For partially supported claims, narrow wording and reverify or omit. Allow explicit uncertainty labels only when meaningful (e.g. "the authors report X; independent replication was not found in scanned sources"). Do not convert an unsupported fact into acceptable content by adding a vague caveat.
4. Mark interpretations, hypotheses, recommendations and original examples as such. They may derive from supported claims, but must not masquerade as observed facts. Any factual premises still need verification.
5. Render final output using approved claims; if an optional Editor changes substantive claims, reverify changed claims. Code checks final citation mapping and that no required sections/status are missing.
6. Record gate decision, reasons, omissions, source coverage and run status. If correction fails, publish only verified subset with partial status or no research report. Never label unverified findings as verified.

### Report metadata contract

Every report JSON includes `schemaVersion`, `reportId`, `workflowId`, `runId`, `generatedAt`, `windowStart`, `windowEnd`, `timezone`, `status`, `coverage[]`, `items[]`, `sections[]`, `claims[]` or claim references, `sources[]`, `warnings[]`, `usageSummary`, and optional `learning`/`lab`. Include source failures, known gaps, count of candidates and omitted/truncated items. Markdown is derived from the same structured record, not independently generated. Avoid repeated coverage statements in every item; use clear header/footer status.

## Testing and evaluation requirements

Leverage deterministic unit/integration tests and offline fixtures first. Tests must never require paid API calls by default. Separate optional live contract tests behind explicit opt-in and budget cap. Make failure output actionable.

### Ownership and access

Keep this specification in the application repository. The development agent may read the requirements, metrics, thresholds, rubrics and public examples. Deterministic describes repeatability. Independent describes who controls the test and its verdict.

| Owner | Scope | What the development agent receives |
|---|---|---|
| Application repository | Unit, integration and contract tests, development fixtures, public regression cases, offline runner | Full code, data and diagnostics |
| Independent QA owner | Private acceptance tests, hidden inputs, gold labels, scoring implementation and release decision | Aggregate results and reviewed defect summaries |
| Human release owner | Approval of threshold changes, exceptions and activation of paid scheduling | Decision and approved policy version |

One person may perform both human roles. Keep private materials in a separate private repository or equivalently isolated storage. The development agent must never create, fetch, edit or run the private suite. It implements the documented application interface and development tests. QA independently owns the hidden suite. Public policy edits require owner approval before taking effect. The independent gate checks the approved policy revision.

Evaluate the exact candidate build in an isolated process or container with a narrow CLI or API. Record commit SHA, artifact digest and configuration version. Keep QA credentials, evaluator files, expected outputs and scoring logic outside the application environment. Supply only the current case input. Disable external network access for offline runs. Keep raw logs, traces, snapshots, caches and case-level artifacts private. Share only reviewed summaries that omit hidden inputs, answers and identifying details. Run the independent gate outside application-controlled CI. A development CI pass alone cannot approve release.

QA must verify that the development identity cannot read private fixtures and that a deliberately failing candidate cannot mark itself passed. If independent infrastructure is absent, mark the gate `not_run` and continue development without claiming independent validation.

### Required deterministic tests

- Canonical ID/URL/date parsing; arXiv revisions; same paper from multiple sources; unrelated similar titles; absent dates; updated old paper vs newly published paper.
- Source cursor overlap, incomplete pagination, rate limit/Retry-After, transient failure, malformed XML/JSON, source schema changes, conditional GET, truncation status and recovery.
- Timezone and DST transitions in Europe/Prague, daily/Wed/Sat/Sun slot selection, catch-up, overlapping triggers, idempotent retry, crash recovery and duplicate report prevention.
- Score computation, unknown score handling, stable ties, topic weights, candidate caps, selection exclusions and no significant items case.
- Budget reservations, concurrent requests, request/token limits, timeout with uncertain billing, missing pricing, monthly rollover, cache invalidation and no paid calls after exhaustion.
- Schema rejection of unknown item/evidence IDs, malformed output, bounded repair, verification failures, changed claims after editing, broken source references, Markdown/JSON consistency.
- SSRF attempts, malicious redirects, prompt-injection fixtures, HTML/script in source content, path traversal, secrets not logged, oversized payload.
- No LLM invocation for deterministic stages; run using a mock client that records calls and assert exact expected upper bounds. Verify a repeated unchanged run does not reanalyze unchanged evidence.

### AI quality evaluation dataset

Create a small version-controlled fixture dataset (initial target 20–30 manually reviewable examples) with expected labels and allowed evidence. Include: relevant vs popular irrelevant paper; incremental vs truly distinct contribution; exaggerated author claim; incomparable benchmarks; missing baseline; fabricated citation; numerical unit error; contradictory papers; insufficient full text; duplicate news coverage; false deprecation signal; prompt injection in a paper; no new research; new source with incomplete historical coverage; known code repository unrelated to paper; unsupported practical conclusion.

Use deterministic checks first, then optional model-based judging with a fixed rubric. Calibrate judge against manually labeled examples. Record precision/recall or rubric scores, sample size, model/prompt versions and disagreements. Do not treat model judgments as ground truth. Test changes to prompts/models/config on frozen fixtures before deploying.

Use the single release table below for metric definitions. Store user feedback without automatically changing scoring. Add public regression examples for real failures only after checking for overlap with private cases.

## Evaluation implementation contract

The application team creates a versioned development dataset and a TypeScript evaluation runner with JSON and Markdown reports. Start with 20–30 development scenarios covering every listed failure mode. Before production readiness require at least 50 distinct scenarios in total, including at least 20 held out by independent QA. For example, 30 development plus 20 private cases qualify. Report counts for each split separately. Never count multiple runs of the same case as new scenarios.

Group related publications, revisions, translations, syndicated coverage, paraphrases and synthetic variants of one underlying case in the same split. QA checks overlap against the development set before freezing a version. Use development cases for tuning. Reserve held-out cases for release candidates. If a hidden case is disclosed or used for tuning, retire its family from the holdout, add a sanitized regression to development and replace it before the next gate. Record changes to the dataset version and rerun comparisons on a common version.

Target 100 distinct human-audited factual claims across report fixtures. Record sampling method, coverage by workflow and exact counts. A smaller sample requires a documented reason and explicit human review before paid activation. This target is separate from the scenario count.

Include positive and negative cases, ambiguous inputs, multilingual titles, recent/old revisions and contradictory evidence. Use fixed seeds/time, fixture snapshots, prompt/model versions and stable expected labels. Never present synthetic papers as real research. Run default tests/evals without network or paid LLM calls (mock outputs and deterministic evaluation). A separately opted-in live evaluation uses the global budget and explicit per-run limit; report it as `not_run` if credentials/budget unavailable, never as passed.

### Required evaluation record

Keep private records in QA storage. Separate immutable case definitions from per-run observations. Together they record `caseId`, role/workflow, input fixture ID, expected item/claim IDs or allowed outcomes, rubric version, severity, evidence IDs, actual output, pass/fail/skip reason, model/prompt/schema version (if used), latency and cost. Distinguish mocked role contract tests, deterministic assertions, human audit and real-model quality evaluation. A mock proves wiring, not reasoning quality. Report exact denominators, counts, precision/recall, confidence limitations, regressions and unrun cases; do not manufacture metrics for unavailable live runs.

| Metric | Measurement | Release rule |
|---|---|---|
| Schema and evidence ID validity | valid published structures / published structures; exact ID joins | 100%; any failure blocks affected report |
| Known metadata accuracy | correct dates, versions, authors, IDs / audited known fields | 100% on deterministic fixtures |
| Grounded factual claim rate | supported atomic factual claims / all audited factual claims (unverifiable counts as not supported) | ≥98% human-audited target; known unsupported material claims always blocked |
| Unsupported numerical assertions | count of wrong/unsupported figures, units, scope or baselines in published audited set | 0; any known material failure blocks release |
| Relevance precision | human-labeled relevant published items / all human-labeled published items | ≥85% initial target; also report recall on labeled eligible candidates to expose over-filtering |
| Exact duplicate publication | unchanged item/version published twice within daily stream, excluding explicit revisions | 0 on regression fixtures |
| Budget / tool-policy breaches | dispatched calls exceeding configured limits or invoking disallowed capabilities | 0; any breach is critical |
| Source failure disclosure | correctly labeled incomplete runs / fixture runs with source failures | 100% |
| Trend grounding | themes with required distinct evidence IDs, comparable coverage and caveats / audited themes | 100% structural requirement; human review of semantic interpretation |
| Schedule reliability | successful slots / due slots; track partial, skipped, failed and canceled separately | 99% operational aspiration after observation; no claim before sufficient data |

A known unsupported claim is not permitted merely because an aggregate metric passes. Low sample counts are not statistical validation. An inaccessible or unverified citation is not automatically false, but it cannot support a substantive fact without relevant evidence. Audit fact-checker false positives and false negatives independently. Critical failures include injection-triggered action, fabricated evidence, cap bypass, leaked secrets, unsupported material claims, duplicate run side effects and falsely declared full-text access.

### Decision rules

- Block the affected report on a publication gate failure. A correctly withheld unsafe report is a successful negative test. Score the observed decision against the expected outcome.
- Block release for any critical failure, failed mandatory assertion or missing required independent evidence. A failed gate takes precedence over an incomplete one. Record skipped, unavailable and zero-denominator metrics separately as unmeasured. Never count them as passes. Unavailable optional live tests leave the affected paid mode disabled.
- Treat the 98% grounding, 85% relevance and 85% role scores as review targets. A missed target or a regression over five percentage points requires investigation and recorded owner disposition before approving the affected mode. No exception permits a critical failure or publication of a known unsupported claim. Schedule reliability is monitored after deployment.
- Include positive cases requiring publication and negative cases requiring abstention. A system that suppresses every eligible item fails the positive cases. Report omissions, recall and partial coverage alongside precision.
- Record quality and cost together. Compare candidate and baseline on the same eligible cases under equal caps. Include retries and tool charges. Report total spend, completed cases, cost per successful case and excluded cases. Never interpret fewer completed cases as demonstrated savings.

### Role evaluation rubric

Use 0–2 per dimension (0 incorrect/absent, 1 partial, 2 correct). Human reviewers define expected labels for ambiguous cases; judges receive original evidence and the rubric, not the generating agent's self-assessment. For each case divide the sum of scores by twice the number of applicable dimensions. Predeclare applicability and treat missing required dimensions as zero. Average case percentages equally within each role. Report case counts and completion rates separately. For repeated trials, predeclare the repeat count and average within each case first. Keep all critical failures visible. Start with a proposed normalized 85% mean quality target per live-tested role and zero critical failures. Compare to the last approved model/prompt using the same held-out dataset and budget. A quality regression is a decrease of more than 5 percentage points or any new critical failure; investigate before release. If no approved baseline exists, label first measurement as baseline. No model-judge-only release signoff for critical safety or evidence criteria.

| Role | Rubric dimensions |
|---|---|
| Scout | relevance, novelty restraint, classification, uncertainty and evidence IDs |
| Analyst | method fidelity, baseline/metric correctness, access disclosure, applicability caveats |
| Reviewer | real limitations, confounders, missing evidence vs negative evidence, actionable corrections |
| Trend Analyst | distinct evidence, coverage-aware comparison, counterevidence, no unsupported maturity labels |
| Educator | technical accuracy, appropriate difficulty, quiz alignment, faithful caveats |
| Lab Designer | 60-minute feasibility, TypeScript orientation, safe setup, measurable acceptance criteria |
| Fact Checker | support classification, numeric and scope correctness, false acceptance/rejection, correction grounding |
| Editor (if enabled) | readability, preservation of citations/uncertainty, no new factual claim |

### Required CI / release gates

1. Every change: strict type check, lint, unit/integration/contract tests, offline fixture evals. Tests fail on unexpected network/paid calls. Exercise migrations and a temporary SQLite database.
2. Before each phase completion: run documented workflow fixtures, compare expected structured JSON and derived Markdown semantically, verify caps and publication safety, document actual results and blockers.
3. Before changing model/prompt/schema: run frozen regression cases; optional live candidate-vs-baseline evaluation within approved budget. If not live-tested, do not claim improved AI quality or production-readiness for paid reasoning. Leave affected paid mode gated pending review.
4. Before production approval, independent QA runs the private acceptance suite and records the reviewed artifact digest, dataset and policy versions, gate status, reviewer and timestamp. Reject stale or missing approval for a different build. Reuse earlier live evidence only for unchanged behavior with documented owner approval.
5. Before enabling unattended live scheduling: verify source contracts, model/pricing config, ledger behavior, scheduler recovery, source coverage and human-audited report samples. Record review status and explicitly enable paid mode; no automatic enablement by a test runner.
6. After release: add real failures to regression suite, audit feedback/false positives, monitor coverage and cost; disable affected source/role/workflow if critical failures occur. No automatic prompt or scoring changes from feedback.

Suggested scripts: `npm test`, `npm run test:contract`, `npm run eval` (offline), `npm run eval:live -- --max-cost ...` (opt-in, cap-lowering only). Use nonzero exit codes for failed or incomplete required gates. Only a fully passed required gate exits successfully. Report optional skipped checks separately. Actual CLI may differ if documented.

