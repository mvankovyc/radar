import type { MouseEvent } from 'react';
import type { SiteHalt } from '../../../src/hosting/site-schema.ts';
import { renderMarkdown } from '../../../src/ui/markdown.ts';
import { statusOf } from '../format.ts';

export function Badge({ status }: { status: string }) {
  const s = statusOf(status);
  return <span className={`badge ${s.tone}`}>{s.label}</span>;
}

export function HaltBanner({ halt }: { halt: SiteHalt | null }) {
  if (halt === null) return null;
  if (halt.halted === null) return <div className="banner good" role="status">Paid calls allowed: no unreviewed overage.</div>;
  return <div className="banner bad" role="alert"><strong>Paid calls halted.</strong> {halt.halted} <a href="#/config">Details</a></div>;
}

/** Links in a report open outside the app; only absolute http(s) links exist (the renderer drops others). */
function openOutside(e: MouseEvent<HTMLElement>): void {
  const a = (e.target as HTMLElement).closest('a');
  if (a === null) return;
  const url = a.getAttribute('href') ?? '';
  if (!/^https?:\/\//i.test(url)) return;
  e.preventDefault();
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * The report's Markdown through the radar's own renderer (src/ui/markdown.ts), which HTML-escapes
 * all text first and emits only a fixed set of tags; raw HTML in a report never passes through.
 */
export function Markdown({ text }: { text: string }) {
  return <article onClick={openOutside} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;
}
