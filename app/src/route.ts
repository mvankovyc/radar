import { SITE_SECTIONS, type SiteSection } from '../../src/hosting/site-schema.ts';

/** Hash routes: #/, #/daily, #/daily/2026-12-25, #/daily/2026-12-25/r2, #/config, #/settings. */
export type Route =
  | { name: 'home' }
  | { name: 'section'; section: SiteSection; date: string | null; revision: number | null }
  | { name: 'config' }
  | { name: 'settings' }
  | { name: 'missing' };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  if (path === '/') return { name: 'home' };
  if (path === '/config') return { name: 'config' };
  if (path === '/settings') return { name: 'settings' };
  const m = /^\/([a-z-]+)(?:\/(\d{4}-\d{2}-\d{2})(?:\/r([1-9]\d{0,3}))?)?$/.exec(path);
  const section = m?.[1];
  if (m === null || section === undefined || !(SITE_SECTIONS as readonly string[]).includes(section)) return { name: 'missing' };
  return { name: 'section', section: section as SiteSection, date: m[2] ?? null, revision: m[3] === undefined ? null : Number(m[3]) };
}

export function href(r: Route): string {
  switch (r.name) {
    case 'home': return '#/';
    case 'config': return '#/config';
    case 'settings': return '#/settings';
    case 'missing': return '#/';
    case 'section': return `#/${r.section}${r.date === null ? '' : `/${r.date}${r.revision === null ? '' : `/r${String(r.revision)}`}`}`;
  }
}
