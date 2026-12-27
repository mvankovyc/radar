/** Deterministic canonicalization helpers. No network, no LLM. */

const NEW_ARXIV = /(?<![\d.])(\d{4}\.\d{4,5})(?:v(\d+))?(?![\d])/;
const OLD_ARXIV = /(?<![a-z-])([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v(\d+))?(?!\d)/;

export interface ArxivRef {
  id: string;
  version: number | null;
}

/** Extract an arXiv id (without version) and version from an id, abs/pdf URL or "arXiv:" string. */
export function parseArxivRef(value: string): ArxivRef | null {
  const text = value.trim().replace(/^arxiv:/i, '');
  const match = NEW_ARXIV.exec(text) ?? OLD_ARXIV.exec(text);
  if (match?.[1] === undefined) return null;
  const [yymm] = match[1].split('.');
  if (yymm !== undefined && /^\d{4}$/.test(yymm)) {
    const month = Number(yymm.slice(2));
    if (month < 1 || month > 12) return null;
  }
  return { id: match[1], version: match[2] === undefined ? null : Number(match[2]) };
}

/** Lowercased bare DOI (10.xxxx/...), or null. */
export function normalizeDoi(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const match = /\b(10\.\d{4,9}\/\S+)/i.exec(value.trim());
  if (match?.[1] === undefined) return null;
  return match[1].replace(/[.,;)\]]+$/, '').toLowerCase();
}

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src)$/i;

/** Canonical form of a web URL for exact matching: https, lowercase host, no fragment/tracking/trailing slash. */
export function normalizeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.protocol = 'https:';
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  url.hash = '';
  url.port = '';
  const kept = [...url.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k)).sort(([a], [b]) => a.localeCompare(b));
  url.search = '';
  for (const [k, v] of kept) url.searchParams.append(k, v);
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
  return url.toString();
}

export function canonicalArxivUrl(id: string): string {
  return `https://arxiv.org/abs/${id}`;
}

/** Collapse whitespace and strip control characters; keeps original casing. */
export function cleanText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Plain text from untrusted HTML: drops scripts/styles and tags, decodes basic entities. Never rendered as HTML. */
export function htmlToText(html: string): string {
  const withoutBlocks = html.replace(/<(script|style|iframe|object)[\s\S]*?<\/\1\s*>/gi, ' ');
  const withoutTags = withoutBlocks.replace(/<[^>]*>/g, ' ');
  const decoded = withoutTags.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    if (code.startsWith('#')) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
  return cleanText(decoded);
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** Title tokens for exact signatures and lexical similarity. */
export function titleTokens(title: string): string[] {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((t) => t.length > 0);
}

function authorSurname(name: string): string {
  const tokens = titleTokens(name);
  return tokens[tokens.length - 1] ?? '';
}

/**
 * Exact title+author signature. Two records with the same signature are treated as the same work
 * only when neither carries a conflicting arXiv id or DOI.
 */
export function titleAuthorSignature(title: string, authors: readonly string[]): string | null {
  const tokens = titleTokens(title);
  if (tokens.length < 3 || authors.length === 0) return null;
  const surnames = authors.map(authorSurname).filter((s) => s !== '').sort();
  if (surnames.length === 0) return null;
  return `${tokens.join(' ')}|${surnames.join(',')}`;
}

/** Jaccard similarity over title token sets; used only to flag possible duplicates for review. */
export function titleSimilarity(a: string, b: string): number {
  // Light plural folding so "Harness"/"Harnesses" compare equal; similarity only flags, never merges.
  const fold = (t: string): string =>
    t.endsWith('sses') ? t.slice(0, -2) : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t;
  const sa = new Set(titleTokens(a).map(fold));
  const sb = new Set(titleTokens(b).map(fold));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** Feed category comparison form: lowercase, "&" -> "and", trimmed, whitespace collapsed. */
export function normalizeCategory(name: string): string {
  return name.toLowerCase().replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
}
