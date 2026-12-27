import { extractionQuality, parseAbsPage, parsePaperHtml, type OutlineEntry, type TextUnit } from '../collectors/arxiv-fulltext.ts';
import { isAllowed, parseRobots, type RobotsRules } from '../collectors/robots.ts';
import type { Db } from '../database/db.ts';
import { HttpError, type HttpClient } from '../http/client.ts';
import type { Logger } from '../observability/logger.ts';
import type { Settings } from '../schemas/config.ts';
import { sha256Hex } from '../util/hash.ts';

/**
 * Full-text retrieval for one selected paper version (ARCHITECTURE "Wednesday Deep Dive" step 2).
 *
 * Policy (arXiv robots.txt and Terms of Use, read 2026-12-23): /abs and /html are allowed for
 * generic agents with Crawl-delay 15 (the configured rate-limit group); content may be stored for
 * personal use, not redistributed. So: robots.txt is checked, the version-pinned abstract page is
 * read, and only an HTML link it lists for the same id and version is followed. Only a bounded,
 * section-balanced selection of excerpts is stored, once per version. A definite "no HTML version"
 * outcome is stored too, so later runs never refetch; transient failures store nothing.
 */

export type PaperAccess = 'full_text' | 'partial_text' | 'abstract_only';

export interface EvidenceUnit {
  id: string;
  ordinal: number;
  sectionId: string | null;
  locator: string;
  kind: 'abstract' | 'paragraph' | 'table' | 'caption';
  text: string;
  access: PaperAccess;
  /** URL the excerpt came from (abstract page or HTML version). */
  url: string;
  retrievedAt: string;
}

export interface PaperText {
  versionId: string;
  access: PaperAccess;
  absUrl: string;
  textUrl: string | null;
  reason: string;
  outline: OutlineEntry[];
  evidence: EvidenceUnit[];
  /** True when nothing was fetched in this run (stored earlier). */
  fromStore: boolean;
}

export interface PaperRef {
  versionId: string;
  arxivId: string;
  versionNumber: number | null;
  abstract: string | null;
  title: string;
}

export class TransientRetrievalError extends Error {
  override name = 'TransientRetrievalError';
}

type Category = 'intro' | 'background' | 'method' | 'evaluation' | 'limitations' | 'conclusion' | 'other';

const CATEGORY_RULES: [Category, RegExp][] = [
  ['limitations', /limitation|threats? to validity|discussion|future work|broader impact/i],
  ['conclusion', /conclusion|summary/i],
  ['evaluation', /evaluat|experiment|result|benchmark|ablation|empirical|performance|case stud|setup/i],
  ['background', /related work|background|preliminar|prior work|literature/i],
  ['intro', /introduction|motivation/i],
  ['method', /method|approach|design|architecture|framework|system|algorithm|model|implementation|overview|technique|observation/i],
];

/** Share of the excerpt budget per category; unused budget is redistributed in document order. */
const SHARE: Record<Category, number> = { intro: 0.12, background: 0.08, method: 0.3, evaluation: 0.35, limitations: 0.1, conclusion: 0.05, other: 0 };

function categorize(heading: string): Category | null {
  for (const [cat, re] of CATEGORY_RULES) if (re.test(heading)) return cat;
  return null;
}

/** Deterministic, section-balanced selection of excerpt units within a character budget. */
export function selectUnits(units: TextUnit[], outline: OutlineEntry[], maxChars: number, maxUnits: number): TextUnit[] {
  const topHeading = new Map(outline.filter((o) => !o.id.includes('.')).map((o) => [o.id, o.heading]));
  const cat = (u: TextUnit): Category => categorize(u.sectionHeading) ?? categorize(topHeading.get(u.sectionId.split('.')[0] ?? '') ?? '') ?? 'other';
  const priority = (u: TextUnit, c: Category): number => {
    if (c === 'evaluation') return u.kind === 'table' || u.kind === 'caption' || /\d/.test(u.text) ? 0 : 1;
    if (c === 'limitations') return /limit|however|fail|cannot|only|threat|future/i.test(u.text) ? 0 : 1;
    return 0;
  };
  const chosen = new Set<number>();
  let used = 0;
  const take = (u: TextUnit, cap: number): boolean => {
    if (chosen.size >= maxUnits || used + u.text.length > cap) return false;
    chosen.add(u.ordinal);
    used += u.text.length;
    return true;
  };
  const categories = (Object.keys(SHARE) as Category[]).filter((c) => SHARE[c] > 0);
  const pools = new Map(categories.map((c) => [c, units.filter((u) => cat(u) === c).sort((a, b) => priority(a, c) - priority(b, c) || a.ordinal - b.ordinal)]));
  const spentBy = new Map<Category, number>();
  // 1. One unit per category first, so a short Limitations section is never starved.
  for (const c of categories) {
    const first = pools.get(c)?.[0];
    if (first !== undefined && take(first, maxChars)) spentBy.set(c, first.text.length);
  }
  // 2. Then each category up to its share of the budget.
  for (const c of categories) {
    const budget = Math.floor(maxChars * SHARE[c]);
    let spent = spentBy.get(c) ?? 0;
    for (const u of pools.get(c) ?? []) {
      if (chosen.has(u.ordinal)) continue;
      if (spent + u.text.length > budget) continue;
      if (take(u, maxChars)) spent += u.text.length;
    }
  }
  for (const u of units) if (!chosen.has(u.ordinal)) take(u, maxChars);
  return units.filter((u) => chosen.has(u.ordinal));
}

export function evidenceId(versionId: string, text: string): string {
  return `ev_${sha256Hex(`${versionId}|${sha256Hex(text)}`).slice(0, 16)}`;
}

export class PaperTextService {
  private readonly robots = new Map<string, RobotsRules>();
  private readonly deps: { db: Db; http: HttpClient; settings: Settings; now: () => Date; logger: Logger };

  constructor(deps: { db: Db; http: HttpClient; settings: Settings; now: () => Date; logger: Logger }) {
    this.deps = deps;
  }

  /** Stored text for a version, or a fresh retrieval. Throws TransientRetrievalError on retryable failures. */
  async retrieve(paper: PaperRef, signal: AbortSignal): Promise<PaperText> {
    const stored = this.load(paper);
    if (stored !== null) return stored;
    const { deepDive } = this.deps.settings;
    const { fullText } = deepDive;
    const version = paper.versionNumber === null ? '' : `v${String(paper.versionNumber)}`;
    const absUrl = `https://arxiv.org/abs/${paper.arxivId}${version}`;
    try {
      await this.assertRobots(absUrl, signal);
      const abs = await this.get(absUrl, signal);
      const info = parseAbsPage(abs, absUrl, fullText.approvedHosts);
      if (info.htmlUrl === null) return this.persist(paper, absUrl, null, 'abstract_only', 'no HTML version is listed on the abstract page', [], []);
      if (paper.versionNumber !== null && info.htmlVersion !== paper.versionNumber) {
        return this.persist(paper, absUrl, null, 'abstract_only', `HTML is listed for v${String(info.htmlVersion)}, not the selected v${String(paper.versionNumber)}`, [], []);
      }
      await this.assertRobots(info.htmlUrl, signal);
      const html = await this.get(info.htmlUrl, signal);
      const extraction = parsePaperHtml(html, deepDive.maxUnitChars);
      const quality = extractionQuality(extraction.stats);
      if (quality.access === null) return this.persist(paper, absUrl, info.htmlUrl, 'abstract_only', quality.reason, extraction.outline, []);
      const units = selectUnits(extraction.units, extraction.outline, deepDive.maxEvidenceChars, deepDive.maxStoredUnits);
      return this.persist(paper, absUrl, info.htmlUrl, quality.access, quality.reason, extraction.outline, units, sha256Hex(html));
    } catch (error) {
      // Unreachable robots.txt is temporary: refuse now, store nothing, retry another day.
      if (error instanceof RobotsDenied && error.unreachable) throw new TransientRetrievalError(error.message);
      if (error instanceof RobotsDenied) return this.persist(paper, absUrl, null, 'abstract_only', error.message, [], []);
      if (error instanceof HttpError && !error.retriable && error.statusCode === 404) {
        return this.persist(paper, absUrl, null, 'abstract_only', `${error.url} returned 404`, [], []);
      }
      throw new TransientRetrievalError(error instanceof Error ? error.message : String(error));
    }
  }

  private async get(url: string, signal: AbortSignal): Promise<string> {
    const { fullText } = this.deps.settings.deepDive;
    const res = await this.deps.http.get({ url, approvedHosts: fullText.approvedHosts, rateLimit: fullText.rateLimit, timeoutMs: fullText.timeoutMs, accept: 'text/html' }, signal);
    if (res.kind !== 'ok') throw new HttpError('unexpected 304 without a conditional request', { url, statusCode: 304, retriable: false, attempts: res.attempts });
    return res.body;
  }

  private async assertRobots(url: string, signal: AbortSignal): Promise<void> {
    const parsed = new URL(url);
    let rules = this.robots.get(parsed.origin);
    if (rules === undefined) {
      try {
        rules = parseRobots(await this.get(`${parsed.origin}/robots.txt`, signal));
      } catch (error) {
        // RFC 9309: 4xx means no restrictions; unreachable means complete disallow.
        rules = error instanceof HttpError && error.statusCode !== null && error.statusCode >= 400 && error.statusCode < 500 ? { mode: 'full', rules: [] } : { mode: 'none', rules: [] };
      }
      this.robots.set(parsed.origin, rules);
    }
    if (!isAllowed(rules, parsed.pathname + parsed.search)) {
      // An unreachable robots.txt is not cached across runs: the next run asks again.
      if (rules.mode === 'none') this.robots.delete(parsed.origin);
      throw new RobotsDenied(rules.mode === 'none' ? `robots.txt unreachable for ${parsed.origin}` : `robots.txt disallows ${parsed.pathname}`, rules.mode === 'none');
    }
  }

  private abstractUnit(paper: PaperRef, absUrl: string, at: string): EvidenceUnit {
    const text = paper.abstract ?? paper.title;
    return { id: evidenceId(paper.versionId, text), ordinal: 0, sectionId: null, locator: paper.abstract === null ? 'title' : 'abstract', kind: 'abstract', text, access: 'abstract_only', url: absUrl, retrievedAt: at };
  }

  /** Abstract-only text without persisting anything (all full-text attempts failed transiently). */
  abstractOnly(paper: PaperRef, reason: string): PaperText {
    const absUrl = `https://arxiv.org/abs/${paper.arxivId}${paper.versionNumber === null ? '' : `v${String(paper.versionNumber)}`}`;
    return { versionId: paper.versionId, access: 'abstract_only', absUrl, textUrl: null, reason, outline: [], evidence: [this.abstractUnit(paper, absUrl, this.deps.now().toISOString())], fromStore: false };
  }

  private persist(paper: PaperRef, absUrl: string, textUrl: string | null, access: PaperAccess, reason: string, outline: OutlineEntry[], units: TextUnit[], contentHash: string | null = null): PaperText {
    const { db, now } = this.deps;
    const at = now().toISOString();
    const evidence: EvidenceUnit[] = [this.abstractUnit(paper, absUrl, at), ...units.map((u) => ({
      id: evidenceId(paper.versionId, u.text), ordinal: u.ordinal, sectionId: u.sectionId, locator: u.locator, kind: u.kind, text: u.text, access, url: textUrl ?? absUrl, retrievedAt: at,
    }))];
    const insert = db.prepare(`INSERT INTO evidence (id, version_id, source_url, retrieved_at, locator, excerpt, content_hash, access, ordinal, section_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET ordinal = COALESCE(evidence.ordinal, excluded.ordinal)`);
    for (const e of evidence) insert.run(e.id, paper.versionId, e.url, at, e.locator, e.text, sha256Hex(e.text), e.access, e.ordinal, e.sectionId);
    db.prepare(`INSERT INTO paper_texts (version_id, abs_url, text_url, access, retrieved_at, content_hash, outline_json, extraction_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(paper.versionId, absUrl, textUrl, access, at, contentHash, JSON.stringify(outline), JSON.stringify({ units: units.length }), reason);
    db.prepare('UPDATE item_versions SET extraction_status = ? WHERE id = ?').run(access, paper.versionId);
    this.deps.logger.info('paper text stored', { versionId: paper.versionId, access, reason, units: units.length });
    return { versionId: paper.versionId, access, absUrl, textUrl, reason, outline, evidence, fromStore: false };
  }

  private load(paper: PaperRef): PaperText | null {
    const row = this.deps.db.prepare('SELECT abs_url, text_url, access, outline_json, reason FROM paper_texts WHERE version_id = ?').get(paper.versionId) as
      | { abs_url: string; text_url: string | null; access: PaperAccess; outline_json: string; reason: string | null }
      | undefined;
    if (row === undefined) return null;
    const rows = this.deps.db.prepare(`SELECT id, ordinal, section_id, locator, excerpt, access, source_url, retrieved_at FROM evidence WHERE version_id = ? AND ordinal IS NOT NULL ORDER BY ordinal`).all(paper.versionId) as unknown as
      { id: string; ordinal: number; section_id: string | null; locator: string | null; excerpt: string; access: PaperAccess; source_url: string; retrieved_at: string }[];
    const evidence: EvidenceUnit[] = rows.map((r) => ({
      id: r.id, ordinal: r.ordinal, sectionId: r.section_id, locator: r.locator ?? 'excerpt', text: r.excerpt, access: r.access, url: r.source_url, retrievedAt: r.retrieved_at,
      kind: r.ordinal === 0 ? 'abstract' : /, table \d+$/.test(r.locator ?? '') ? 'table' : /, caption \d+$/.test(r.locator ?? '') ? 'caption' : 'paragraph',
    }));
    if (!evidence.some((e) => e.ordinal === 0)) evidence.unshift(this.abstractUnit(paper, row.abs_url, this.deps.now().toISOString()));
    return { versionId: paper.versionId, access: row.access, absUrl: row.abs_url, textUrl: row.text_url, reason: row.reason ?? '', outline: JSON.parse(row.outline_json) as OutlineEntry[], evidence, fromStore: true };
  }
}

class RobotsDenied extends Error {
  override name = 'RobotsDenied';
  readonly unreachable: boolean;

  constructor(message: string, unreachable: boolean) {
    super(message);
    this.unreachable = unreachable;
  }
}
