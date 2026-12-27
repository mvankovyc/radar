import { DomUtils, parseDocument } from 'htmlparser2';
import { cleanText, truncate } from '../services/normalize.ts';
import { parseSourceDate } from '../util/time.ts';

/**
 * Deterministic extraction from untrusted HTML. Nothing here depends on CSS class names: links are
 * selected by URL path rules, metadata by standard tags (OpenGraph, article:*, JSON-LD, <time>).
 */

type Node = ReturnType<typeof parseDocument>['children'][number];
type Element = Extract<Node, { attribs: Record<string, string> }>;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Parse human dates like "Published July 8th, 2026", "Dec 15, 2026" or "8 July 2026" as UTC midnight. */
export function parseHumanDate(text: string): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?\b/.exec(text);
  if (iso?.[0] !== undefined) return parseSourceDate(iso[0].length === 10 ? `${iso[0]}T00:00:00Z` : iso[0]);
  const monthFirst = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i.exec(text);
  const dayFirst = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?,?\s+(\d{4})\b/i.exec(text);
  const parts = monthFirst !== null
    ? { month: monthFirst[1], day: monthFirst[2], year: monthFirst[3] }
    : dayFirst !== null ? { month: dayFirst[2], day: dayFirst[1], year: dayFirst[3] } : null;
  if (parts?.month === undefined || parts.day === undefined || parts.year === undefined) return null;
  const month = MONTHS.indexOf(parts.month.slice(0, 3).toLowerCase());
  const day = Number(parts.day);
  const year = Number(parts.year);
  if (month < 0 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCDate() !== day) return null;
  return parseSourceDate(date.toISOString());
}

function text(node: Node | Node[]): string {
  return cleanText(DomUtils.textContent(node));
}

function elements(root: Node | Node[], name: string): Element[] {
  return DomUtils.getElementsByTagName(name, root, true);
}

function dateWithin(node: Node): string | null {
  for (const time of elements(node, 'time')) {
    const fromAttr = parseHumanDate(time.attribs.datetime ?? '');
    if (fromAttr !== null) return fromAttr;
    const fromText = parseHumanDate(text(time));
    if (fromText !== null) return fromText;
  }
  return parseHumanDate(text(node));
}

/** Closest <article>/<li> ancestor, used as the card that holds a link's date. */
function card(node: Element): Element | null {
  let current = node.parent;
  for (let depth = 0; current !== null && depth < 6; depth++) {
    if ('name' in current && (current.name === 'article' || current.name === 'li')) return current;
    current = current.parent;
  }
  return null;
}

export interface LinkRules {
  approvedHosts: readonly string[];
  includePathPrefixes?: readonly string[] | undefined;
  excludePathPrefixes: readonly string[];
  includePathPattern?: string | undefined;
}

/** Stable fetchable key for an article URL: no fragment/query, `index.html` folded to its directory. */
export function articleKey(url: URL): string {
  const path = url.pathname.replace(/\/index\.html?$/i, '/');
  return `${url.protocol}//${url.hostname.toLowerCase()}${path}`;
}

export function pathMatches(pathname: string, rules: LinkRules): boolean {
  if (rules.excludePathPrefixes.some((p) => pathname.startsWith(p))) return false;
  const byPrefix = rules.includePathPrefixes?.some((p) => pathname.startsWith(p) && pathname.length > p.length) ?? false;
  const byPattern = rules.includePathPattern !== undefined && new RegExp(rules.includePathPattern).test(pathname);
  return byPrefix || byPattern;
}

export interface IndexLink {
  url: string;
  title: string | null;
  publishedAt: string | null;
  /** Order of first appearance on the page (index pages usually list newest first). */
  position: number;
}

export interface IndexExtraction {
  anchorsTotal: number;
  links: IndexLink[];
}

export function extractIndexLinks(html: string, pageUrl: string, rules: LinkRules): IndexExtraction {
  const doc = parseDocument(html);
  const anchors = elements(doc, 'a');
  const byKey = new Map<string, IndexLink>();
  for (const a of anchors) {
    const href = a.attribs.href;
    if (href === undefined || href.trim() === '') continue;
    let url: URL;
    try {
      url = new URL(href.trim(), pageUrl);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (!rules.approvedHosts.includes(url.hostname.toLowerCase())) continue;
    if (!pathMatches(url.pathname, rules)) continue;
    const key = articleKey(url);

    const heading = ['h1', 'h2', 'h3', 'h4'].flatMap((h) => elements(a, h))[0];
    // Overlay/card links often have no text; their accessible name is a standard attribute.
    const label = cleanText(heading === undefined ? text(a) : text(heading)) || cleanText(a.attribs['aria-label'] ?? '') || cleanText(a.attribs.title ?? '');
    const container = card(a);
    const date = dateWithin(a) ?? (container === null ? null : dateWithin(container));

    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { url: key, title: label === '' ? null : truncate(label, 300), publishedAt: date, position: byKey.size });
    } else {
      if (existing.title === null && label !== '') existing.title = truncate(label, 300);
      existing.publishedAt ??= date;
    }
  }
  return { anchorsTotal: anchors.length, links: [...byKey.values()] };
}

export interface ArticleMeta {
  title: string | null;
  description: string | null;
  publishedAt: string | null;
  modifiedAt: string | null;
  canonicalUrl: string | null;
  authors: string[];
}

function jsonLdObjects(doc: ReturnType<typeof parseDocument>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value !== null && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      out.push(obj);
      if ('@graph' in obj) visit(obj['@graph']);
    }
  };
  for (const script of elements(doc, 'script')) {
    if ((script.attribs.type ?? '').toLowerCase() !== 'application/ld+json') continue;
    try {
      visit(JSON.parse(DomUtils.textContent(script)));
    } catch {
      // Malformed JSON-LD is ignored; other metadata sources still apply.
    }
  }
  return out;
}

function stringField(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function jsonLdAuthors(obj: Record<string, unknown>): string[] {
  const raw = obj.author;
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.flatMap((a) => {
    if (typeof a === 'string') return [a];
    if (a !== null && typeof a === 'object') {
      const name = (a as Record<string, unknown>).name;
      return typeof name === 'string' ? [name] : [];
    }
    return [];
  });
}

/** Strip a trailing site name from <title> ("Post | Blog", "Post \ Anthropic"). */
function stripSiteSuffix(title: string): string {
  return title.replace(/\s+[|\\–—-]\s+[^|\\–—-]{1,60}$/, '').trim();
}

export function extractArticleMeta(html: string, pageUrl: string, approvedHosts: readonly string[]): ArticleMeta {
  const doc = parseDocument(html);
  const meta = new Map<string, string>();
  for (const m of elements(doc, 'meta')) {
    const key = (m.attribs.property ?? m.attribs.name ?? m.attribs.itemprop ?? '').toLowerCase();
    const content = m.attribs.content;
    if (key !== '' && content !== undefined && content.trim() !== '' && !meta.has(key)) meta.set(key, content.trim());
  }
  const ld = jsonLdObjects(doc).filter((o) => typeof o.headline === 'string' || typeof o.datePublished === 'string');
  const ldFirst = ld[0];

  const h1 = elements(doc, 'h1')[0];
  const titleTag = elements(doc, 'title')[0];
  const title = meta.get('og:title') ?? meta.get('twitter:title') ?? (ldFirst === undefined ? null : stringField(ldFirst, 'headline'))
    ?? (h1 === undefined ? null : text(h1) || null) ?? (titleTag === undefined ? null : stripSiteSuffix(text(titleTag)) || null);

  const published = parseSourceDate(meta.get('article:published_time'))
    ?? (ldFirst === undefined ? null : parseSourceDate(stringField(ldFirst, 'datePublished')))
    ?? parseSourceDate(meta.get('citation_publication_date')?.replace(/\//g, '-'))
    ?? parseSourceDate(meta.get('date'))
    ?? ((): string | null => {
      const t = elements(doc, 'time')[0];
      return t === undefined ? null : parseHumanDate(t.attribs.datetime ?? '') ?? parseHumanDate(text(t));
    })();
  const modified = parseSourceDate(meta.get('article:modified_time')) ?? (ldFirst === undefined ? null : parseSourceDate(stringField(ldFirst, 'dateModified')));

  const canonicalLink = elements(doc, 'link').find((l) => (l.attribs.rel ?? '').toLowerCase().split(/\s+/).includes('canonical'));
  const canonicalRaw = canonicalLink?.attribs.href ?? meta.get('og:url') ?? null;
  let canonical: string | null = null;
  if (canonicalRaw !== null) {
    try {
      const u = new URL(canonicalRaw, pageUrl);
      // A canonical pointing off the approved hosts is not trusted.
      if ((u.protocol === 'https:' || u.protocol === 'http:') && approvedHosts.includes(u.hostname.toLowerCase())) canonical = articleKey(u);
    } catch {
      canonical = null;
    }
  }

  const authorMeta = meta.get('author') ?? meta.get('article:author');
  const authors = [...new Set([...(authorMeta === undefined || /^https?:/.test(authorMeta) ? [] : [authorMeta]), ...(ldFirst === undefined ? [] : jsonLdAuthors(ldFirst))].map(cleanText).filter((a) => a !== ''))];
  const description = meta.get('og:description') ?? meta.get('description') ?? (ldFirst === undefined ? null : stringField(ldFirst, 'description'));

  return {
    title: title === null ? null : truncate(cleanText(title), 500),
    description: description === null ? null : truncate(cleanText(description), 2000),
    publishedAt: published,
    modifiedAt: modified,
    canonicalUrl: canonical,
    authors: authors.slice(0, 50),
  };
}
