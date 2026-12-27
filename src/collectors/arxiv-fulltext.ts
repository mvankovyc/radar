import { Parser } from 'htmlparser2';

/**
 * Parsing for arXiv paper pages (pure functions; fetching lives in services/paper-text.ts).
 *
 * Selection uses semantic HTML and standard metadata only, never CSS class names (CLAUDE.md):
 * - abstract page: `<meta name="citation_*">` tags and links whose path is `/html/<id>v<n>`;
 * - HTML paper: the `<article>` element, `<section id>` nesting with its first h2-h4 heading,
 *   `<p>` paragraphs, and `<table>` / `<figcaption>` inside `<figure>` (standalone tables are
 *   equation layout, not results). `<math>` contributes its standard `alttext` attribute.
 * Extracted text is untrusted data: it is stored and quoted, never interpreted.
 */

export interface AbsPageInfo {
  /** `citation_arxiv_id` without a version suffix, when present. */
  arxivId: string | null;
  title: string | null;
  /** Absolute URL of the HTML version on an approved host, or null when none is listed. */
  htmlUrl: string | null;
  /** Version number in the HTML link (`v2` -> 2). */
  htmlVersion: number | null;
}

export function parseAbsPage(html: string, pageUrl: string, approvedHosts: readonly string[]): AbsPageInfo {
  const meta = new Map<string, string>();
  const links: string[] = [];
  new Parser(
    {
      onopentag(name, attrs) {
        if (name === 'meta' && attrs.name?.startsWith('citation_') === true && attrs.content !== undefined) {
          if (!meta.has(attrs.name)) meta.set(attrs.name, attrs.content);
        } else if (name === 'a' && attrs.href !== undefined) links.push(attrs.href);
      },
    },
    { decodeEntities: true },
  ).end(html);

  const arxivId = meta.get('citation_arxiv_id')?.trim() ?? null;
  let htmlUrl: string | null = null;
  let htmlVersion: number | null = null;
  for (const href of links) {
    let url: URL;
    try {
      url = new URL(href, pageUrl);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || !approvedHosts.includes(url.hostname)) continue;
    const m = /^\/html\/(\d{4}\.\d{4,5})v(\d+)\/?$/.exec(url.pathname);
    if (m === null || (arxivId !== null && m[1] !== arxivId)) continue;
    htmlUrl = `https://${url.hostname}/html/${m[1] ?? ''}v${m[2] ?? ''}`;
    htmlVersion = Number(m[2]);
    break;
  }
  return { arxivId, title: meta.get('citation_title')?.trim() ?? null, htmlUrl, htmlVersion };
}

export type UnitKind = 'paragraph' | 'table' | 'caption';

export interface TextUnit {
  ordinal: number;
  sectionId: string;
  sectionHeading: string;
  kind: UnitKind;
  text: string;
  truncated: boolean;
  /** Human-readable anchor, e.g. "§VI-B Evaluating Performance, ¶2". */
  locator: string;
}

export interface OutlineEntry {
  id: string;
  level: number;
  heading: string;
}

export interface PaperExtraction {
  title: string | null;
  outline: OutlineEntry[];
  units: TextUnit[];
  stats: { sections: number; paragraphs: number; tables: number; captions: number; chars: number };
}

const SKIP = new Set(['script', 'style', 'nav', 'header', 'footer', 'button', 'svg', 'img', 'annotation', 'annotation-xml', 'noscript', 'form']);
const SECTION_ID = /^(S\d+(\.SS\d+)*(\.SSS\d+)*|A\d+(\.SS\d+)*)$/;

function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return { text: (end > max * 0.5 ? cut.slice(0, end + 1) : cut).trim(), truncated: true };
}

/** Extract sections, paragraphs, result tables and captions from an arXiv HTML paper. */
export function parsePaperHtml(html: string, maxUnitChars: number): PaperExtraction {
  const outline: OutlineEntry[] = [];
  const units: TextUnit[] = [];
  const sections: { id: string; heading: string; level: number; counts: Record<UnitKind, number>; headingPending: boolean }[] = [];
  let title: string | null = null;
  let articleDepth = 0;
  let skipDepth = 0;
  let figureDepth = 0;
  let headingBuf: string | null = null;
  let titleBuf: string | null = null;
  let capture: { kind: UnitKind; buf: string; depth: number } | null = null;
  let tableRows: string[] | null = null;
  let row: string[] | null = null;
  let cell: string | null = null;
  let depth = 0;

  const current = () => sections.at(-1);
  const append = (t: string): void => {
    if (skipDepth > 0) return;
    if (titleBuf !== null) titleBuf += t;
    if (headingBuf !== null) headingBuf += t;
    else if (cell !== null) cell += t;
    else if (capture !== null) capture.buf += t;
  };
  const emit = (kind: UnitKind, raw: string): void => {
    const sec = current();
    const text = clean(raw);
    if (sec === undefined || text.length < (kind === 'paragraph' ? 40 : 20)) return;
    sec.counts[kind]++;
    const { text: clipped, truncated } = clip(text, maxUnitChars);
    const mark = kind === 'paragraph' ? `¶${String(sec.counts.paragraph)}` : kind === 'table' ? `table ${String(sec.counts.table)}` : `caption ${String(sec.counts.caption)}`;
    units.push({ ordinal: units.length + 1, sectionId: sec.id, sectionHeading: sec.heading, kind, text: clipped, truncated, locator: `§${sec.heading || sec.id}, ${mark}` });
  };

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        depth++;
        if (name === 'article') articleDepth++;
        if (articleDepth === 0) return;
        if (skipDepth > 0 || SKIP.has(name)) {
          skipDepth++;
          return;
        }
        if (name === 'math') {
          if (attrs.alttext !== undefined) append(` ${attrs.alttext} `);
          skipDepth++;
          return;
        }
        if (name === 'h1' && title === null && sections.length === 0) titleBuf = '';
        if (name === 'section') {
          const id = attrs.id ?? '';
          // References and unknown sections are not evidence units.
          sections.push({ id: SECTION_ID.test(id) ? id : '', heading: '', level: sections.length + 1, counts: { paragraph: 0, table: 0, caption: 0 }, headingPending: true });
        }
        if (/^h[2-6]$/.test(name) && current()?.headingPending === true) headingBuf = '';
        if (name === 'figure') figureDepth++;
        if (current()?.id === '' || current() === undefined) return;
        if (name === 'p' && capture === null) capture = { kind: 'paragraph', buf: '', depth };
        if (name === 'figcaption' && capture === null) capture = { kind: 'caption', buf: '', depth };
        if (name === 'table' && figureDepth > 0 && tableRows === null) tableRows = [];
        if (name === 'tr' && tableRows !== null) row = [];
        if ((name === 'td' || name === 'th') && row !== null) cell = '';
      },
      ontext(text) {
        if (articleDepth > 0) append(text);
      },
      onclosetag(name) {
        const closingDepth = depth;
        depth--;
        if (articleDepth === 0) return;
        if (skipDepth > 0) {
          skipDepth--;
          return;
        }
        if (name === 'article') articleDepth--;
        if (name === 'h1' && titleBuf !== null) {
          title = clean(titleBuf) || null;
          titleBuf = null;
        }
        if (/^h[2-6]$/.test(name) && headingBuf !== null) {
          const sec = current();
          if (sec !== undefined) {
            sec.heading = clean(headingBuf).slice(0, 160);
            sec.headingPending = false;
            if (sec.id !== '') outline.push({ id: sec.id, level: sec.level, heading: sec.heading });
          }
          headingBuf = null;
        }
        if ((name === 'td' || name === 'th') && cell !== null && row !== null) {
          row.push(clean(cell));
          cell = null;
        }
        if (name === 'tr' && row !== null && tableRows !== null) {
          if (row.some((c) => c !== '')) tableRows.push(row.join(' | '));
          row = null;
        }
        if (name === 'table' && tableRows !== null) {
          emit('table', tableRows.join('; '));
          tableRows = null;
        }
        if ((name === 'p' || name === 'figcaption') && capture !== null && capture.depth === closingDepth) {
          emit(capture.kind, capture.buf);
          capture = null;
        }
        if (name === 'figure') figureDepth--;
        if (name === 'section') sections.pop();
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);

  const stats = {
    sections: outline.length,
    paragraphs: units.filter((u) => u.kind === 'paragraph').length,
    tables: units.filter((u) => u.kind === 'table').length,
    captions: units.filter((u) => u.kind === 'caption').length,
    chars: units.reduce((n, u) => n + u.text.length, 0),
  };
  return { title, outline, units, stats };
}

/** Classify extraction quality. Too little text means the template changed or the page is not a paper. */
export function extractionQuality(stats: PaperExtraction['stats']): { access: 'full_text' | 'partial_text' | null; reason: string } {
  if (stats.sections >= 3 && stats.paragraphs >= 10 && stats.chars >= 5000) return { access: 'full_text', reason: `${String(stats.sections)} sections, ${String(stats.paragraphs)} paragraphs, ${String(stats.tables)} tables` };
  if (stats.sections >= 1 && stats.paragraphs >= 3 && stats.chars >= 1500) return { access: 'partial_text', reason: `only ${String(stats.sections)} sections / ${String(stats.paragraphs)} paragraphs extracted` };
  return { access: null, reason: `HTML yielded too little text (${String(stats.paragraphs)} paragraphs, ${String(stats.chars)} chars): structure may have changed` };
}
