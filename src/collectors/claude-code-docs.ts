import { HttpError, type HttpClient } from '../http/client.ts';
import type { Settings } from '../schemas/config.ts';
import { isAllowed, parseRobots, type RobotsRules } from './robots.ts';

/**
 * The Claude Code documentation as the Sunday lesson's only source (docs/SUNDAY_CLAUDE_CODE.md).
 *
 * - The index is `llms.txt`; a page is fetched only when the index lists it, at
 *   `<pageBaseUrl><path>.md` (Markdown, no HTML scraping). URLs come from config and the index
 *   path pattern, never from a model.
 * - robots.txt is honoured (unreachable = nothing allowed, RFC 9309).
 * - Page text is untrusted data. The pages open with a front-matter block addressed to AI agents
 *   (seen 2026-12-26: `agent: instructions: Use this search API ...`); it is removed, never followed.
 * - Health stays truthful: every page reports fetched / not_modified / stored_copy / unavailable with
 *   the reason, and a body that is not Markdown is a parse failure, not an empty page.
 */

export type DocsSettings = Settings['sundayLab']['docs'];

export interface DocIndexEntry {
  path: string;
  title: string;
  description: string;
}

export interface DocSection {
  heading: string;
  text: string;
}

export type FetchOutcome = 'fetched' | 'not_modified' | 'stored_copy' | 'unavailable';

export interface StoredDocPage {
  id: string;
  path: string;
  body: string;
  contentHash: string;
  etag: string | null;
  lastModified: string | null;
  firstRetrievedAt: string;
  lastRetrievedAt: string;
}

/** Persistence the fetcher needs (implemented by LabRepository). */
export interface DocPageStore {
  latestDocPage(path: string): StoredDocPage | null;
  saveDocPage(p: { path: string; url: string; contentHash: string; body: string; bytes: number; etag: string | null; lastModified: string | null; at: string }): string;
  touchDocPage(id: string, p: { etag: string | null; lastModified: string | null; at: string }): void;
}

export interface FetchedDoc {
  path: string;
  /** Link for the reader (the HTML page, built from config and the path). */
  url: string;
  outcome: FetchOutcome;
  note: string | null;
  page: StoredDocPage | null;
}

export interface DocsFetchResult {
  index: FetchedDoc;
  entries: DocIndexEntry[] | null;
  pages: FetchedDoc[];
}

const PATH_RE = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*){0,2}$/;
export const INDEX_PATH = 'llms.txt';

export class DocsParseError extends Error {
  override name = 'DocsParseError';
}

/** Index lines: `- [Title](<pageBaseUrl><path>.md): description` (description optional). */
export function parseDocsIndex(text: string, pageBaseUrl: string): DocIndexEntry[] {
  const base = pageBaseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^\\s*-\\s+\\[(.{1,200}?)\\]\\(${base}([a-z0-9][a-z0-9/-]{0,120})\\.md\\)(?::\\s*(.*))?$`);
  const seen = new Set<string>();
  const entries: DocIndexEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = line.exec(raw);
    if (m === null) continue;
    const path = m[2] ?? '';
    if (!PATH_RE.test(path) || seen.has(path)) continue;
    seen.add(path);
    entries.push({ path, title: (m[1] ?? '').trim(), description: (m[3] ?? '').trim().slice(0, 400) });
  }
  if (entries.length === 0) throw new DocsParseError('the documentation index lists no pages in the expected format');
  return entries;
}

/** Drop the agent front matter, the index notice and link targets; keep text, lists and code. */
export function cleanDocMarkdown(body: string): string {
  let text = body.replace(/\r\n?/g, '\n');
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---\n', 4);
    if (end !== -1) text = text.slice(end + 5);
  }
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  // The "> ## Documentation Index" notice before the title points agents elsewhere: not lesson content.
  while (i < lines.length && !/^#\s/.test(lines[i] ?? '')) {
    if (!/^>/.test(lines[i] ?? '') && (lines[i] ?? '').trim() !== '') break;
    i++;
  }
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const f = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(line);
    if (f !== null) {
      const mark = (f[1] ?? '').slice(0, 3);
      fence = fence === null ? mark : fence === mark ? null : fence;
      out.push(line);
      continue;
    }
    if (fence !== null) {
      out.push(line);
      continue;
    }
    out.push(line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\((?:[^()\s]|\([^)]*\))+\)/g, '$1')
      .replace(/<\/?[A-Za-z][A-Za-z0-9]*(?:\s[^<>]*)?>/g, ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The page title (first `# ` heading) and its sections at `##` / `###`, outside code fences. */
export function splitSections(clean: string): { title: string | null; sections: DocSection[] } {
  let title: string | null = null;
  const sections: DocSection[] = [];
  let current: DocSection = { heading: 'Introduction', text: '' };
  let fence: string | null = null;
  const push = (): void => {
    current.text = current.text.trim();
    if (current.text !== '') sections.push(current);
  };
  for (const line of clean.split('\n')) {
    const f = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(line);
    if (f !== null) {
      const mark = (f[1] ?? '').slice(0, 3);
      fence = fence === null ? mark : fence === mark ? null : fence;
    } else if (fence === null) {
      const h = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
      if (h !== null) {
        if ((h[1] ?? '').length === 1 && title === null) {
          title = (h[2] ?? '').trim();
          continue;
        }
        push();
        current = { heading: (h[2] ?? '').trim().slice(0, 120), text: '' };
        continue;
      }
    }
    current.text += `${line}\n`;
  }
  push();
  return { title, sections };
}

function looksLikeMarkdown(body: string): boolean {
  const head = body.slice(0, 2000).trimStart().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html')) return false;
  return /^#\s+\S/m.test(body);
}

export interface DocsFetchDeps {
  http: HttpClient;
  docs: DocsSettings;
  store: DocPageStore;
  now: () => Date;
  signal: AbortSignal;
  userAgentToken: string;
}

function pageUrl(docs: DocsSettings, path: string): string {
  return path === INDEX_PATH ? docs.indexUrl : `${docs.pageBaseUrl}${path}.md`;
}

/** The address a reader opens: the HTML documentation page (code-made). */
export function readerUrl(docs: DocsSettings, path: string): string {
  return `${docs.pageBaseUrl}${path}`;
}

/** Fetch the index and the given pages, falling back to the last stored copy when a fetch fails. */
export async function fetchDocs(deps: DocsFetchDeps, paths: readonly string[]): Promise<DocsFetchResult> {
  const { docs, store } = deps;
  const origin = new URL(docs.indexUrl).origin;
  let robots: RobotsRules;
  let robotsNote: string | null = null;
  try {
    const r = await deps.http.get({ url: `${origin}/robots.txt`, approvedHosts: docs.approvedHosts, rateLimit: docs.rateLimit, timeoutMs: docs.timeoutMs, accept: 'text/plain' }, deps.signal);
    robots = r.kind === 'ok' ? parseRobots(r.body, deps.userAgentToken) : { mode: 'full', rules: [] };
  } catch (error) {
    if (error instanceof HttpError && error.statusCode !== null && error.statusCode >= 400 && error.statusCode < 500) robots = { mode: 'full', rules: [] };
    else {
      robots = { mode: 'none', rules: [] };
      robotsNote = `robots.txt unreachable (${error instanceof Error ? error.message : String(error)}); nothing fetched`;
    }
  }

  const one = async (path: string): Promise<FetchedDoc> => {
    const url = pageUrl(docs, path);
    const link = path === INDEX_PATH ? docs.indexUrl : readerUrl(docs, path);
    const stored = store.latestDocPage(path);
    const fallback = (reason: string): FetchedDoc => (stored === null
      ? { path, url: link, outcome: 'unavailable', note: reason, page: null }
      : { path, url: link, outcome: 'stored_copy', note: `${reason}; using the copy retrieved ${stored.lastRetrievedAt.slice(0, 10)}`, page: stored });
    if (!isAllowed(robots, new URL(url).pathname)) return fallback(robotsNote ?? `robots.txt disallows ${new URL(url).pathname}`);
    try {
      const r = await deps.http.get({
        url, approvedHosts: docs.approvedHosts, rateLimit: docs.rateLimit, timeoutMs: docs.timeoutMs,
        accept: path === INDEX_PATH ? 'text/plain' : 'text/markdown, text/plain;q=0.9',
        ...(stored === null ? {} : { conditional: { etag: stored.etag, lastModified: stored.lastModified } }),
      }, deps.signal);
      const at = deps.now().toISOString();
      if (r.kind === 'not_modified') {
        if (stored === null) return { path, url: link, outcome: 'unavailable', note: 'server answered 304 without a stored copy', page: null };
        store.touchDocPage(stored.id, { etag: r.etag ?? stored.etag, lastModified: r.lastModified ?? stored.lastModified, at });
        return { path, url: link, outcome: 'not_modified', note: null, page: { ...stored, lastRetrievedAt: at } };
      }
      if (path !== INDEX_PATH && !looksLikeMarkdown(r.body)) return fallback('parse failure: the response is not a Markdown page');
      const id = store.saveDocPage({ path, url, contentHash: r.contentHash, body: r.body, bytes: r.bytes, etag: r.etag, lastModified: r.lastModified, at });
      const saved = store.latestDocPage(path);
      return { path, url: link, outcome: 'fetched', note: null, page: saved?.id === id ? saved : { id, path, body: r.body, contentHash: r.contentHash, etag: r.etag, lastModified: r.lastModified, firstRetrievedAt: at, lastRetrievedAt: at } };
    } catch (error) {
      if (deps.signal.aborted) throw error;
      return fallback(`fetch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const index = await one(INDEX_PATH);
  let entries: DocIndexEntry[] | null = null;
  if (index.page !== null) {
    try {
      entries = parseDocsIndex(index.page.body, docs.pageBaseUrl);
    } catch (error) {
      index.outcome = 'unavailable';
      index.note = `parse failure: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const pages: FetchedDoc[] = [];
  for (const path of paths) {
    if (entries !== null && !entries.some((e) => e.path === path)) {
      pages.push({ path, url: readerUrl(docs, path), outcome: 'unavailable', note: 'the documentation index no longer lists this page (update config/curriculum.json)', page: null });
      continue;
    }
    pages.push(await one(path));
  }
  return { index, entries, pages };
}
