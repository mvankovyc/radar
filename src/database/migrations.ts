/**
 * Versioned, append-only migrations. Never edit an applied migration; add a new one.
 * All timestamps are ISO-8601 UTC text. Unknown dates are NULL.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
  /**
   * Table rebuilds (SQLite's 12-step ALTER procedure) need foreign keys off during the
   * migration; integrity is re-verified with PRAGMA foreign_key_check before commit.
   */
  rebuildsTables?: boolean;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: 'collection-foundation',
    sql: `
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  integration_status TEXT NOT NULL CHECK (integration_status IN ('verified', 'unverified', 'unavailable')),
  status TEXT NOT NULL DEFAULT 'never_run'
    CHECK (status IN ('never_run', 'ok', 'partial', 'failed', 'skipped')),
  cursor TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  coverage_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('live', 'fixture')),
  config_version TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed', 'skipped', 'budget_exceeded', 'cancelled')),
  summary_json TEXT,
  error TEXT
);

CREATE TABLE source_fetches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  source_id TEXT NOT NULL REFERENCES sources(id),
  url TEXT NOT NULL,
  status_code INTEGER,
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  etag TEXT,
  last_modified TEXT,
  content_hash TEXT,
  bytes INTEGER,
  not_modified INTEGER NOT NULL CHECK (not_modified IN (0, 1)),
  error TEXT
);
CREATE INDEX source_fetches_url ON source_fetches(url, started_at);

CREATE TABLE research_items (
  id TEXT PRIMARY KEY,
  canonical_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('paper', 'engineering_post', 'release', 'review', 'other')),
  arxiv_id TEXT UNIQUE,
  doi TEXT UNIQUE,
  canonical_url TEXT NOT NULL,
  normalized_url TEXT,
  title TEXT NOT NULL,
  title_signature TEXT,
  published_at TEXT,
  discovered_at TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (review_status IN ('preprint', 'submitted', 'accepted', 'peer_reviewed', 'unknown')),
  artifact_status TEXT NOT NULL DEFAULT 'not_checked'
    CHECK (artifact_status IN ('available', 'unavailable', 'not_checked', 'unknown')),
  updated_at TEXT NOT NULL
);
CREATE INDEX research_items_url ON research_items(normalized_url);
CREATE INDEX research_items_signature ON research_items(title_signature);

CREATE TABLE item_versions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES research_items(id),
  version_key TEXT NOT NULL,
  version_number INTEGER,
  version_date TEXT,
  source_updated_at TEXT,
  title TEXT NOT NULL,
  abstract TEXT,
  content_hash TEXT NOT NULL,
  extraction_status TEXT NOT NULL DEFAULT 'metadata_only'
    CHECK (extraction_status IN ('metadata_only', 'abstract_only', 'partial_text', 'full_text', 'failed')),
  prefilter_status TEXT CHECK (prefilter_status IN ('candidate', 'exploration', 'filtered_out')),
  prefilter_reason TEXT,
  prefilter_score REAL,
  prefilter_version TEXT,
  first_seen_at TEXT NOT NULL,
  UNIQUE (item_id, version_key)
);

CREATE TABLE source_sightings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES sources(id),
  item_id TEXT NOT NULL REFERENCES research_items(id),
  version_id TEXT NOT NULL REFERENCES item_versions(id),
  source_item_key TEXT NOT NULL,
  original_url TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  first_run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  last_run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  categories_json TEXT NOT NULL,
  popularity_json TEXT NOT NULL,
  UNIQUE (source_id, version_id, source_item_key)
);

CREATE TABLE authors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE item_authors (
  item_id TEXT NOT NULL REFERENCES research_items(id),
  position INTEGER NOT NULL,
  author_id INTEGER NOT NULL REFERENCES authors(id),
  PRIMARY KEY (item_id, position)
);

CREATE TABLE topics (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'medium', 'low')),
  weight REAL NOT NULL
);

CREATE TABLE item_topics (
  version_id TEXT NOT NULL REFERENCES item_versions(id),
  topic_id TEXT NOT NULL REFERENCES topics(id),
  matched_terms_json TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('keyword')),
  PRIMARY KEY (version_id, topic_id)
);

-- Lexically similar records kept separate and flagged for review (never auto-merged).
CREATE TABLE possible_duplicates (
  item_id TEXT NOT NULL REFERENCES research_items(id),
  other_item_id TEXT NOT NULL REFERENCES research_items(id),
  similarity REAL NOT NULL,
  method TEXT NOT NULL,
  flagged_at TEXT NOT NULL,
  PRIMARY KEY (item_id, other_item_id),
  CHECK (item_id < other_item_id)
);
`,
  },
{
    version: 2,
    name: 'research-post-type-and-source-health',
    // SQLite cannot alter a CHECK constraint: rebuild research_items. Child foreign keys refer
    // to the table by name, so they resolve to the rebuilt table.
    rebuildsTables: true,
    sql: `
CREATE TABLE research_items_v2 (
  id TEXT PRIMARY KEY,
  canonical_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('paper', 'research_post', 'engineering_post', 'release', 'review', 'other')),
  arxiv_id TEXT UNIQUE,
  doi TEXT UNIQUE,
  canonical_url TEXT NOT NULL,
  normalized_url TEXT,
  title TEXT NOT NULL,
  title_signature TEXT,
  published_at TEXT,
  discovered_at TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (review_status IN ('preprint', 'submitted', 'accepted', 'peer_reviewed', 'unknown')),
  artifact_status TEXT NOT NULL DEFAULT 'not_checked'
    CHECK (artifact_status IN ('available', 'unavailable', 'not_checked', 'unknown')),
  updated_at TEXT NOT NULL
);
INSERT INTO research_items_v2 SELECT id, canonical_key, type, arxiv_id, doi, canonical_url, normalized_url, title,
  title_signature, published_at, discovered_at, review_status, artifact_status, updated_at FROM research_items;
DROP TABLE research_items;
ALTER TABLE research_items_v2 RENAME TO research_items;
CREATE INDEX research_items_url ON research_items(normalized_url);
CREATE INDEX research_items_signature ON research_items(title_signature);

-- One row per source per collection or health-check run.
CREATE TABLE source_health (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  source_id TEXT NOT NULL REFERENCES sources(id),
  checked_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('healthy', 'empty', 'not_modified', 'degraded', 'structure_changed', 'fetch_failed', 'blocked', 'skipped')),
  message TEXT,
  metrics_json TEXT NOT NULL,
  checks_json TEXT NOT NULL
);
CREATE INDEX source_health_latest ON source_health(source_id, checked_at);

-- Article links seen on HTML index pages, so article pages are fetched once.
CREATE TABLE source_index_links (
  source_id TEXT NOT NULL REFERENCES sources(id),
  url TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'collected', 'out_of_window', 'failed', 'blocked')),
  title TEXT,
  published_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (source_id, url)
);
`,
  },
  {
    version: 3,
    name: 'feed-categories-and-item-decisions',
    sql: `
-- Every feed category ever seen per source, so new categories can be reported.
CREATE TABLE source_categories (
  source_id TEXT NOT NULL REFERENCES sources(id),
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_count INTEGER NOT NULL,
  PRIMARY KEY (source_id, name)
);

-- Relevance decision per in-window feed item per run.
CREATE TABLE feed_item_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  source_id TEXT NOT NULL REFERENCES sources(id),
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'dropped_max_items')),
  rule TEXT NOT NULL CHECK (rule IN ('no_filter', 'category', 'keyword', 'no_match')),
  reason TEXT NOT NULL,
  UNIQUE (run_id, source_id, item_key)
);
CREATE INDEX feed_item_decisions_source ON feed_item_decisions(source_id, run_id);
`,
  },
  {
    version: 4,
    name: 'daily-pulse-budget-roles-reports',
    sql: `
-- Every paid (or mock-priced) model request: reservation first, reconciliation after.
CREATE TABLE budget_ledger (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  workflow_id TEXT NOT NULL,
  month TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  role_id TEXT NOT NULL,
  pricing_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'reconciled', 'uncertain', 'released', 'overage')),
  reserved_cost_micros INTEGER NOT NULL CHECK (reserved_cost_micros >= 0),
  reserved_input_tokens INTEGER NOT NULL CHECK (reserved_input_tokens >= 0),
  reserved_output_tokens INTEGER NOT NULL CHECK (reserved_output_tokens >= 0),
  actual_cost_micros INTEGER,
  actual_input_tokens INTEGER,
  actual_cached_input_tokens INTEGER,
  actual_output_tokens INTEGER,
  request_id TEXT,
  created_at TEXT NOT NULL,
  reconciled_at TEXT,
  note TEXT
);
CREATE INDEX budget_ledger_month ON budget_ledger(month, status);
CREATE INDEX budget_ledger_run ON budget_ledger(run_id);

-- One row per role invocation attempt (including repairs and cache hits).
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  role_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  ledger_id TEXT REFERENCES budget_ledger(id),
  request_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'invalid_output', 'insufficient_evidence', 'budget_exceeded', 'error', 'cache_hit')),
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_micros INTEGER,
  latency_ms INTEGER,
  error TEXT,
  output_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX agent_runs_run ON agent_runs(run_id);

-- Scout component scores per item version; also the scoring cache.
CREATE TABLE scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id TEXT NOT NULL REFERENCES item_versions(id),
  cache_key TEXT NOT NULL,
  scoring_version TEXT NOT NULL,
  relevance INTEGER, novelty INTEGER, applicability INTEGER, evidence INTEGER, reproducibility INTEGER, community INTEGER,
  total REAL,
  rankable INTEGER NOT NULL CHECK (rankable IN (0, 1)),
  confidence TEXT NOT NULL,
  disposition TEXT NOT NULL,
  topics_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  brief_json TEXT NOT NULL,
  missing_evidence_json TEXT NOT NULL,
  agent_run_id TEXT REFERENCES agent_runs(id),
  created_at TEXT NOT NULL,
  UNIQUE (version_id, cache_key)
);

CREATE TABLE evidence (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES item_versions(id),
  source_url TEXT NOT NULL,
  retrieved_at TEXT NOT NULL,
  locator TEXT,
  excerpt TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('full_text', 'partial_text', 'abstract_only', 'metadata_only')),
  UNIQUE (version_id, content_hash)
);

CREATE TABLE claims (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  version_id TEXT NOT NULL REFERENCES item_versions(id),
  field TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('source_fact', 'author_reported_result', 'independent_result', 'interpretation', 'recommendation', 'hypothesis', 'illustrative_example')),
  evidence_ids_json TEXT NOT NULL,
  deterministic_check TEXT NOT NULL,
  verification_status TEXT NOT NULL CHECK (verification_status IN ('pending', 'supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable')),
  explanation TEXT,
  published INTEGER NOT NULL CHECK (published IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  revision INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  config_version TEXT NOT NULL,
  status TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  json_path TEXT,
  markdown_path TEXT,
  generated_at TEXT NOT NULL,
  UNIQUE (workflow_id, slot, revision)
);

CREATE TABLE report_items (
  report_id TEXT NOT NULL REFERENCES reports(id),
  version_id TEXT NOT NULL REFERENCES item_versions(id),
  item_id TEXT NOT NULL REFERENCES research_items(id),
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY (report_id, version_id)
);
CREATE INDEX report_items_version ON report_items(version_id);

-- Prevents overlapping runs of one workflow slot; expired leases may be taken over.
CREATE TABLE workflow_leases (
  workflow_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (workflow_id, slot)
);
`,
  },
  {
    version: 5,
    name: 'agent-runs-reasoning-tokens',
    sql: `
-- Reasoning tokens are billed as output and count toward max_output_tokens; record them per call.
ALTER TABLE agent_runs ADD COLUMN reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0);
`,
  },
  {
    version: 6,
    name: 'deep-dive-paper-text-and-role-cache',
    sql: `
-- Full-text retrieval outcome per paper version: fetched once and reused (no redundant ingestion).
-- Only permitted excerpts are stored (in evidence), never the whole document.
CREATE TABLE paper_texts (
  version_id TEXT PRIMARY KEY REFERENCES item_versions(id),
  abs_url TEXT NOT NULL,
  text_url TEXT,
  access TEXT NOT NULL CHECK (access IN ('full_text', 'partial_text', 'abstract_only')),
  retrieved_at TEXT NOT NULL,
  content_hash TEXT,
  outline_json TEXT NOT NULL,
  extraction_json TEXT NOT NULL,
  reason TEXT
);
-- Evidence units keep document order and their section for citation anchors.
ALTER TABLE evidence ADD COLUMN ordinal INTEGER;
ALTER TABLE evidence ADD COLUMN section_id TEXT;
-- Validated role outputs keyed by role, prompt hash, schema version, model and exact input:
-- an unchanged re-run (e.g. --force) reuses them instead of paying again.
CREATE TABLE role_output_cache (
  cache_key TEXT PRIMARY KEY,
  role_id TEXT NOT NULL,
  output_json TEXT NOT NULL,
  agent_run_id TEXT REFERENCES agent_runs(id),
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 7,
    name: 'merge-aggregator-placeholder-versions',
    sql: `
-- Repair (live data 2026-12-24): a Hugging Face sighting that arrived before arXiv created an
-- 'unversioned:*' placeholder, and arXiv's numbered version then became a second version of the
-- same paper, so both were scored. Merge each such placeholder into the item's latest numbered
-- version (what it would have attached to) and delete it. The repository now promotes instead.
CREATE TEMP TABLE version_merge AS
  SELECT u.id AS old_id,
         (SELECT n.id FROM item_versions n WHERE n.item_id = u.item_id AND n.version_number IS NOT NULL
          ORDER BY n.version_number DESC LIMIT 1) AS new_id,
         u.first_seen_at AS old_seen
  FROM item_versions u
  WHERE u.version_key LIKE 'unversioned:%'
    AND EXISTS (SELECT 1 FROM item_versions n WHERE n.item_id = u.item_id AND n.version_number IS NOT NULL);
-- Published history is never rewritten: placeholders with claims, report items or paper text stay as they are.
DELETE FROM version_merge WHERE old_id IN (SELECT version_id FROM claims UNION SELECT version_id FROM report_items
  UNION SELECT version_id FROM paper_texts);

-- The radar first saw the paper when the aggregator reported it.
UPDATE item_versions SET first_seen_at = (SELECT MIN(m.old_seen) FROM version_merge m WHERE m.new_id = item_versions.id)
  WHERE id IN (SELECT new_id FROM version_merge)
    AND first_seen_at > (SELECT MIN(m.old_seen) FROM version_merge m WHERE m.new_id = item_versions.id);

-- Sightings and topics move (duplicates of rows the numbered version already has are dropped).
UPDATE OR IGNORE source_sightings SET version_id = (SELECT new_id FROM version_merge WHERE old_id = version_id)
  WHERE version_id IN (SELECT old_id FROM version_merge);
DELETE FROM source_sightings WHERE version_id IN (SELECT old_id FROM version_merge);
UPDATE OR IGNORE item_topics SET version_id = (SELECT new_id FROM version_merge WHERE old_id = version_id)
  WHERE version_id IN (SELECT old_id FROM version_merge);
DELETE FROM item_topics WHERE version_id IN (SELECT old_id FROM version_merge);

-- Scores move only when the numbered version has none (its own scoring is kept otherwise);
-- the evidence their briefs cite moves with them.
CREATE TEMP TABLE moved_scores AS
  SELECT DISTINCT version_id AS old_id FROM scores s
  WHERE version_id IN (SELECT old_id FROM version_merge)
    AND NOT EXISTS (SELECT 1 FROM scores t WHERE t.version_id = (SELECT new_id FROM version_merge WHERE old_id = s.version_id));
UPDATE scores SET version_id = (SELECT new_id FROM version_merge WHERE old_id = version_id)
  WHERE version_id IN (SELECT old_id FROM moved_scores);
DELETE FROM scores WHERE version_id IN (SELECT old_id FROM version_merge);
UPDATE OR IGNORE evidence SET version_id = (SELECT new_id FROM version_merge WHERE old_id = version_id)
  WHERE version_id IN (SELECT old_id FROM moved_scores);
DELETE FROM evidence WHERE version_id IN (SELECT old_id FROM version_merge);
DELETE FROM item_versions WHERE id IN (SELECT old_id FROM version_merge);
DROP TABLE moved_scores;
DROP TABLE version_merge;
`,
  },
  {
    version: 8,
    name: 'two-stage-scout-brief-cache',
    // The Scout brief is produced by a second, cached stage; its cache key is kept with the score.
    sql: `ALTER TABLE scores ADD COLUMN brief_cache_key TEXT;`,
  },
  {
    version: 9,
    name: 'weekly-trend-snapshots',
    sql: `
-- Saturday aggregate snapshot: code-calculated counts and coverage for one weekly window.
CREATE TABLE trend_snapshots (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  slot TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  prior_start TEXT NOT NULL,
  baseline TEXT NOT NULL CHECK (baseline IN ('available', 'unavailable')),
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX trend_snapshots_slot ON trend_snapshots(slot);

-- Published trend themes with their supporting / contradicting research items.
CREATE TABLE trends (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES reports(id),
  snapshot_id TEXT NOT NULL REFERENCES trend_snapshots(id),
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  maturity TEXT NOT NULL CHECK (maturity IN ('experimental', 'emerging_practice', 'established', 'declining', 'unknown')),
  evidence_strength TEXT NOT NULL CHECK (evidence_strength IN ('weak', 'moderate', 'strong')),
  distinct_works INTEGER NOT NULL CHECK (distinct_works >= 2),
  small_sample INTEGER NOT NULL CHECK (small_sample IN (0, 1)),
  supporting_item_ids_json TEXT NOT NULL,
  contradicting_item_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX trends_report ON trends(report_id);

-- Practical lab candidates derived from verified weekly findings (consumed by the Sunday Lab).
CREATE TABLE lab_candidates (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES reports(id),
  trend_id TEXT REFERENCES trends(id),
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  item_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 10,
    name: 'sunday-labs',
    sql: `
-- One Sunday lab per report: the validated specification and the user's progress. A lab is never
-- completed automatically; only the user changes status or records measured outcomes.
CREATE TABLE labs (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL UNIQUE REFERENCES reports(id),
  slot TEXT NOT NULL,
  title TEXT NOT NULL,
  source_workflow TEXT NOT NULL CHECK (source_workflow IN ('weekly-intelligence', 'wednesday-deep-dive')),
  source_report_id TEXT NOT NULL REFERENCES reports(id),
  item_ids_json TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('not_started', 'in_progress', 'completed', 'abandoned')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Measured results the user records for a lab metric (free text value; never filled in by code).
CREATE TABLE lab_outcomes (
  id TEXT PRIMARY KEY,
  lab_id TEXT NOT NULL REFERENCES labs(id),
  metric TEXT NOT NULL,
  value TEXT NOT NULL,
  note TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX lab_outcomes_lab ON lab_outcomes(lab_id);
`,
  },
  {
    version: 11,
    name: 'scheduler-slots',
    sql: `
-- Scheduler state per workflow slot: attempts and the last outcome, so a restart resumes instead
-- of repeating work, and retries are bounded. The workflows themselves stay idempotent per slot.
CREATE TABLE schedule_slots (
  workflow_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  slot_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'retry', 'gave_up')),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  last_run_id TEXT,
  last_exit INTEGER,
  last_reason TEXT,
  next_attempt_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workflow_id, slot)
);
`,
  },
  {
    version: 12,
    name: 'budget-reviews',
    sql: `
-- The user's manual budget actions, append-only. An overage stays 'overage' in the ledger
-- (history is not rewritten); a review row lifts the halt. Settling an uncertain reservation
-- reconciles the original ledger row with the late figure; before/after values are kept here.
CREATE TABLE budget_reviews (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES budget_ledger(id),
  action TEXT NOT NULL CHECK (action IN ('overage_reviewed', 'uncertain_settled', 'uncertain_not_billed')),
  note TEXT NOT NULL CHECK (length(note) BETWEEN 3 AND 500),
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('cli', 'ui')),
  created_at TEXT NOT NULL,
  UNIQUE (ledger_id, action)
);
CREATE INDEX budget_reviews_ledger ON budget_reviews(ledger_id);
`,
  },
  {
    version: 13,
    name: 'claude-code-lessons',
    // The Sunday Lab becomes a Claude Code lesson built from the official documentation
    // (docs/SUNDAY_CLAUDE_CODE.md). SQLite cannot alter a CHECK constraint: rebuild labs so a lab
    // can come from the documentation, with no source report.
    rebuildsTables: true,
    sql: `
CREATE TABLE labs_v2 (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL UNIQUE REFERENCES reports(id),
  slot TEXT NOT NULL,
  title TEXT NOT NULL,
  source_workflow TEXT NOT NULL CHECK (source_workflow IN ('weekly-intelligence', 'wednesday-deep-dive', 'claude-code-docs')),
  source_report_id TEXT REFERENCES reports(id),
  item_ids_json TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('not_started', 'in_progress', 'completed', 'abandoned')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO labs_v2 SELECT id, report_id, slot, title, source_workflow, source_report_id, item_ids_json, spec_json, status, created_at, updated_at FROM labs;
DROP TABLE labs;
ALTER TABLE labs_v2 RENAME TO labs;

-- Documentation pages as fetched: one row per distinct content of a path (llms.txt included), so a
-- lesson names exactly the text it was built from and a later change to a page stays visible.
CREATE TABLE doc_pages (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  url TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  body TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  etag TEXT,
  last_modified TEXT,
  first_retrieved_at TEXT NOT NULL,
  last_retrieved_at TEXT NOT NULL,
  UNIQUE (path, content_hash)
);
CREATE INDEX doc_pages_path ON doc_pages(path, last_retrieved_at);

-- Which curriculum lesson a Sunday report covered.
CREATE TABLE lesson_reports (
  report_id TEXT PRIMARY KEY REFERENCES reports(id),
  lesson_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX lesson_reports_lesson ON lesson_reports(lesson_id, status);

-- Statements of a lesson checked against documentation sections (theory, self-check, lab).
CREATE TABLE doc_claims (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  report_id TEXT NOT NULL REFERENCES reports(id),
  part TEXT NOT NULL CHECK (part IN ('theory', 'self_check', 'lab')),
  ref TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('source_fact', 'interpretation', 'illustrative_example')),
  sources_json TEXT NOT NULL,
  deterministic_check TEXT NOT NULL,
  verification_status TEXT NOT NULL CHECK (verification_status IN ('pending', 'supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable')),
  explanation TEXT,
  published INTEGER NOT NULL CHECK (published IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE INDEX doc_claims_report ON doc_claims(report_id);
`,
  },
];
