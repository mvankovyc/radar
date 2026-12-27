# Sunday Lab: Claude Code curriculum (design)

Status: **approved and built offline (2026-12-26).** User decisions: a new lesson every Sunday
(whether or not the last lab was finished), the curriculum below as proposed, and the Sunday limits
raised to 6 calls and 70,000 / 16,000 tokens with the $0.50 cap unchanged (output raised to 24,000 on 2026-12-27 for the Lab Designer at medium effort). The documentation fetch
is live-tested (dry runs against code.claude.com with the mock model, nothing saved); lesson
generation with the real model has **not** run yet. "As built" below records where the build is more
specific than the proposal.

User direction 2026-12-26: "I want to change the Sunday lab logic. I want it to be purely based on
Claude Code Docs (https://code.claude.com/docs/en/overview). It should consist of 2 parts: theory
explanation 30 min and then a small lab to try 30 min. From easy concepts to more complicated."

## What changes

- The Sunday Lab no longer reads the Saturday or Wednesday report. Its only source is the official
  Claude Code documentation. (Saturday keeps producing its lab candidates; nothing reads them.
  The input rule added earlier today becomes obsolete and is removed with the old lab.)
- Each Sunday is one **lesson** of a fixed curriculum, easiest first:
  1. **Theory (about 30 minutes of reading):** what the feature is, why and when to use it, how it
     works, with examples, written only from the lesson's documentation pages.
  2. **Lab (about 30 minutes):** a small hands-on exercise with Claude Code itself in a scratch
     folder, with steps, expected results and a self-check.

## Source: the documentation, checked 2026-12-26

- `https://code.claude.com/robots.txt` allows `/docs/` (it disallows only `/cdn-cgi/` and `/_next/`)
  and sends `Content-Signal: ai-train=yes, search=yes, ai-input=yes`.
- `https://code.claude.com/docs/llms.txt` (57 KB) is the index: 249 pages with a one-line
  description each, grouped as on the site (Getting started, Build with Claude Code, administration,
  reference).
- Every page is also served as Markdown: `https://code.claude.com/docs/en/<page>.md`
  (for example `overview.md`, 17.8 KB, `text/markdown`). No HTML scraping and no CSS selectors.
- Collector: host `code.claude.com` added to the allowlist; only URLs of the form
  `https://code.claude.com/docs/en/<path>.md` that appear in `llms.txt` are fetched (never a URL
  from a model); robots.txt honoured; the existing size, time and redirect limits. Each fetched page
  is stored as evidence with its content hash and retrieval time, so a lesson states "documentation
  as of <date>" and a later change to a page is visible.

## Curriculum (config/curriculum.json, editable)

An ordered list of lessons; each names 1 to 3 documentation pages (by path, checked against
`llms.txt` when the curriculum is loaded). Code picks the lesson; the model never chooses the topic.
Proposed first version, 6 levels, 30 lessons (about seven months of Sundays):

| Level | Lessons (documentation pages) |
|---|---|
| 1 Foundations | Overview (`overview`); first session (`quickstart`); how it works (`how-claude-code-works`); feature map (`features-overview`); everyday workflows (`common-workflows`) |
| 2 Context | CLAUDE.md and memory (`memory`); the `.claude` folder (`claude-directory`); the context window (`context-window`); sessions (`sessions`); best practices (`best-practices`) |
| 3 Control | permissions (`permissions`); permission modes (`permission-modes`); settings (`settings`); models (`model-config`); built-in commands (`commands`) |
| 4 Extend | skills (`skills`); subagents (`sub-agents`); hooks (`hooks-guide`); MCP, first server (`mcp-quickstart`); MCP in depth (`mcp`); output styles (`output-styles`) |
| 5 Automate | headless and scripts (`headless`); worktrees (`worktrees`); GitHub Actions (`github-actions`); scheduled tasks (`scheduled-tasks`); sandboxing (`sandboxing`) |
| 6 Build and review | plugins (`plugins/overview`, `plugins/create`); local code review (`code-review-local`); security guidance (`security-guidance`); agent teams (`agent-teams`) |

Excluded unless you add them: changelog, platform-specific apps (desktop, IDE, web, mobile),
enterprise administration, gateways, cloud providers, self-hosted environments, billing.

**Progress:** the next lesson is the first one without a published Sunday lesson. Whether it waits
for you to mark the previous lab completed is your choice (question below).

## Workflow (one Sunday run)

1. Code: load the curriculum, pick the lesson, fetch its pages (conditional requests; a fetch or
   parse failure is reported, never hidden), store them as evidence.
2. **Technical Educator** (existing role, new prompt version for lessons): writes the theory from
   the page excerpts only: objectives, concepts, how it works, a worked example, common mistakes, a
   5-question self-check. About 1,500 to 2,500 words. Every factual statement cites the excerpt it
   comes from.
3. **Lab Designer** (new prompt version for Claude Code labs): a 30-minute exercise in a new scratch
   folder: 3 to 6 timed steps, the exact things to type into Claude Code or files to create,
   expected results, a self-check per step, an optional stretch.
4. **Fact Checker** (existing role): verifies the theory's factual statements and the lab's
   statements about Claude Code behaviour against the excerpts; unsupported ones are removed, and a
   lesson whose core statements fail is withheld (as today).
5. Code safety checks on the lab (adapted, still fail closed): only a scratch folder; no
   destructive commands (`rm -rf`, `git push --force`, deleting outside the folder); no secrets,
   tokens or environment variables with keys; no installs other than Claude Code itself, which is
   assumed installed; hooks in exercises may only run harmless commands (echo, writing a log in
   the folder); no permission bypass flags (`--dangerously-skip-permissions`, `bypassPermissions`)
   except in a lesson about that flag, and then only as something to read about, never to run;
   links only to the lesson's own documentation pages, added by code.
6. One correction call for wording-only check failures, as AGENTS.md allows ("optional correction
   only if safe to verify within cap"); hard-safety failures are withheld without a correction.
7. Render: `## Part 1: Theory (about 30 minutes)` and `## Part 2: Lab (about 30 minutes)`, the
   documentation pages used (code-made links), "documentation as of <date>". Saved as
   `not_started`; `radar lab` records your progress as today. Shown in `radar ui` and the phone app
   unchanged (they render the Markdown).

## Budget (Sunday caps; raising them is your decision)

Today: $0.50, 3 calls, 24,000 / 8,200 tokens. A lesson needs Educator, Lab Designer, Fact Checker,
one schema repair and one correction: proposed **$0.50 (unchanged), 6 calls, 70,000 / 16,000
tokens**. Estimate at today's measured prices: about $0.01 to $0.03 per Sunday. Measured after the
first live lesson and recorded.

## Tests (offline)

Fixture copies of `llms.txt` and the Markdown pages of two lessons (marked as fixtures);
curriculum loading and validation against the index; lesson selection and progression; collector
health (a missing page or a changed index is reported); theory and lab contracts; every safety
check with a failing example; correction only for wording failures; rendering of both parts;
zero network and model calls in tests.

## Spec changes on approval

PROJECT_SPEC (Sunday output), ARCHITECTURE "Sunday Lab" and the Sunday budget row, AGENTS
(Technical Educator and Lab Designer inputs for Sunday; Sunday call row), `config/sources.json`
(the docs source), new `config/curriculum.json`, IMPLEMENTATION_STATUS (decision and conflict:
the Sunday Lab stops using the research reports).

## As built (2026-12-26)

- **Code:** `src/collectors/claude-code-docs.ts` (index, robots, pages, stored-copy fallback),
  `src/agents/lesson-educator.ts` + `agents/lesson-educator.md` (`lesson-educator-v1`, schema
  `lesson-theory-v1`), `src/agents/lab-designer.ts` + `agents/lab-designer.md` (`lab-designer-v3`,
  schema `cc-lab-design-v1`), `src/services/lab-safety.ts`, `src/reporting/lab-report.ts`
  (`sunday-lesson-report-v1`), `src/workflows/sunday-lab.ts`, migration 13 (`doc_pages`,
  `lesson_reports`, `doc_claims`; `labs` accepts `claude-code-docs` with no source report).
- **Finding (untrusted content):** every documentation page starts with front matter addressed to AI
  agents (`agent: instructions: Use this search API ...` with an endpoint) and a "Documentation Index"
  notice. Code removes both before any model sees the text; no URL from a page is ever fetched.
- **Part 1 timing:** the theory is 1,200-1,600 words (about 15 minutes), then the listed documentation
  sections (about 10 minutes) and the self-check (about 5 minutes). Code sets 30 minutes.
- **Text limit:** 24,000 characters of documentation per lesson, an equal share per page, sections in
  page order, one section at most 4,000 characters; headings not used are listed in the report. Of the
  31 pages, sizes range from 8.5 KB (sandboxing) to 197 KB (mcp); large pages are taught from their
  first sections.
- **Output tokens:** Educator 4,000, Lab Designer 6,000, correction 6,000, Fact Checker 2,000, plus
  6,000 kept for one schema repair = 24,000 (checked by the config schema). Raised 2026-12-27 from
  3,000 per Lab Designer call (16,000 total): at medium reasoning effort the Lab Designer used 2,161
  reasoning tokens and was cut off at 3,000.
- **Statuses:** `published` (theory and lab), `partial` (theory; lab withheld, not designed or not
  verified), `insufficient_evidence` (fewer than 3 verified documentation statements or under half),
  `source_unavailable`, `no_input` (curriculum finished). A published or partial lesson counts as
  covered; an insufficient or unavailable one is retried the next Sunday. `--lesson ID` picks a lesson.
- **Checks:** hard (no correction): `no-urls`, `no-installs-or-destructive`, `no-secrets`,
  `scratch-folder-only`, `no-permission-bypass`, `safe-hooks`. Wording (one correction):
  `time-limit` (20-30 minutes), `measurable-acceptance`, `claude-code-hands-on` (at least 2 steps),
  `valid-json`. Commands, secrets and URLs are checked in all lab text; permission bypass and paths
  outside the folder only in what the learner is told to do, so a pitfall may warn about them.
  Theory text with a URL, a destructive or pipe-to-shell command or a secret is removed by code,
  even when it quotes the documentation.
- **Removed:** the research-lab inputs (Saturday lab candidates and the deep-dive paper), the
  `maxInputAgeDays`, `maxCandidates`, `claimsPerCandidate`, `timeLimitMinutes` and
  `maxOptionalLiveCostMicros` settings, and optional live calls inside labs. Saturday still stores its
  lab candidates; nothing reads them now.
