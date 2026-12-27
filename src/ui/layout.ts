import { esc } from './markdown.ts';

export type Section = 'home' | 'daily' | 'deep-dive' | 'saturday' | 'sunday' | 'config';

export const NAV: { section: Section; href: string; label: string }[] = [
  { section: 'home', href: '/', label: 'Home' },
  { section: 'daily', href: '/daily', label: 'Daily Pulse' },
  { section: 'deep-dive', href: '/deep-dive', label: 'Wednesday Deep Dive' },
  { section: 'saturday', href: '/saturday', label: 'Saturday Intelligence' },
  { section: 'sunday', href: '/sunday', label: 'Sunday Lab' },
  { section: 'config', href: '/config', label: 'Configuration' },
];

/** Report status -> label and tone. Unknown statuses are shown as written, neutral. */
const STATUS: Record<string, [string, 'good' | 'warn' | 'bad' | 'none']> = {
  published: ['Published', 'good'],
  partial: ['Partial', 'warn'],
  limited: ['Limited', 'warn'],
  withheld: ['Withheld', 'bad'],
  operational_status: ['Operational status only', 'bad'],
  no_significant_updates: ['No significant updates', 'none'],
  no_suitable_paper: ['No suitable paper', 'none'],
  no_new_research: ['No new research', 'none'],
  no_input: ['No input', 'none'],
  insufficient_evidence: ['Insufficient evidence', 'none'],
  not_started: ['Not started', 'none'],
  in_progress: ['In progress', 'warn'],
  completed: ['Completed', 'good'],
  abandoned: ['Abandoned', 'none'],
};

export function badge(status: string): string {
  const [label, tone] = STATUS[status] ?? [status, 'none'];
  return `<span class="badge ${tone}">${esc(label)}</span>`;
}

const CSS = `
:root{color-scheme:light dark;--bg:#f7f7f5;--fg:#1c1917;--muted:#5f5a55;--line:#dcd8d3;--card:#fff;--soft:#f0eeeb;
--good:#166534;--goodbg:#dcfce7;--warn:#92400e;--warnbg:#fef3c7;--bad:#b91c1c;--badbg:#fee2e2;--none:#44403c;--nonebg:#e7e5e4;--accent:#1d4ed8}
@media (prefers-color-scheme:dark){:root{--bg:#171513;--fg:#f2f0ee;--muted:#a8a29e;--line:#3a3633;--card:#211f1d;--soft:#2a2725;
--good:#86efac;--goodbg:#14532d;--warn:#fcd34d;--warnbg:#451a03;--bad:#fca5a5;--badbg:#450a0a;--none:#d6d3d1;--nonebg:#3a3633;--accent:#93c5fd}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
a{color:var(--accent)}
header{position:sticky;top:0;z-index:1;background:var(--bg);border-bottom:1px solid var(--line)}
header nav{display:flex;gap:.25rem 1.25rem;flex-wrap:wrap;align-items:center;max-width:1240px;margin:0 auto;padding:.6rem 1.25rem}
header strong{margin-right:auto;font-size:1rem}header nav a{color:var(--fg);text-decoration:none;padding:.2rem 0;font-size:.92rem;border-bottom:2px solid transparent}
header nav a[aria-current]{border-bottom-color:var(--accent);font-weight:600}
main{max-width:1240px;margin:0 auto;padding:1.5rem 1.25rem 4rem}
h1{font-size:1.5rem;line-height:1.3;margin:0 0 1rem}h2{font-size:1.2rem;margin:2rem 0 .75rem}h3{font-size:1.05rem;margin:1.5rem 0 .5rem}
.muted{color:var(--muted)}.small{font-size:.85rem}
.banner{padding:.7rem 1rem;border-radius:6px;margin:0 0 1rem;border:1px solid}
.banner.good{color:var(--good);background:var(--goodbg)}.banner.bad{color:var(--bad);background:var(--badbg)}.banner.warn{color:var(--warn);background:var(--warnbg)}
.badge{display:inline-block;font-size:.75rem;font-weight:600;padding:.05rem .5rem;border-radius:999px;white-space:nowrap}
.badge.good{color:var(--good);background:var(--goodbg)}.badge.warn{color:var(--warn);background:var(--warnbg)}.badge.bad{color:var(--bad);background:var(--badbg)}.badge.none{color:var(--none);background:var(--nonebg)}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:1rem 1.1rem;margin-bottom:1rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:1rem}.grid .card{margin:0}
.card h2,.card h3{margin-top:0}
.layout{display:grid;grid-template-columns:250px minmax(0,1fr);gap:2rem}
@media (max-width:820px){.layout{grid-template-columns:1fr}}
aside ol{list-style:none;margin:0;padding:0}aside li{border-bottom:1px solid var(--line)}
aside li a{display:block;padding:.45rem .3rem;text-decoration:none;color:var(--fg)}aside li a[aria-current]{background:var(--soft);font-weight:600}
aside .date{display:block;font-variant-numeric:tabular-nums}
article{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:1.25rem 1.75rem;max-width:860px;overflow-wrap:anywhere}
article h1{font-size:1.45rem}article h2{font-size:1.2rem;border-top:1px solid var(--line);padding-top:1.25rem}article h2:first-of-type{border-top:0;padding-top:0}
article blockquote{margin:1rem 0;padding:.25rem 1rem;border-left:3px solid var(--line);color:var(--muted)}
pre{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:.8rem 1rem;overflow:auto;font-size:.82rem;line-height:1.45}
code{font-family:ui-monospace,Consolas,monospace;font-size:.88em}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.88rem;margin:.5rem 0}
th,td{text-align:left;padding:.35rem .55rem;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.revs{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin:0 0 1rem}.revs a,.revs span.cur{font-size:.85rem;padding:.1rem .55rem;border:1px solid var(--line);border-radius:4px;text-decoration:none}
.revs span.cur{background:var(--soft);font-weight:600}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem 1rem;margin:.75rem 0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
form{display:grid;gap:.5rem;margin-top:.75rem;max-width:640px}textarea,input[type=text]{font:inherit;padding:.4rem;border:1px solid var(--line);border-radius:4px;background:var(--bg);color:var(--fg)}
.buttons{display:flex;gap:.5rem;flex-wrap:wrap}button{font:inherit;padding:.45rem .9rem;border-radius:4px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer}
button.secondary{background:transparent;color:var(--accent)}
.kind{font-weight:700;font-size:.78rem;letter-spacing:.04em}.kind.overage{color:var(--bad)}
.meter{height:8px;background:var(--soft);border-radius:4px;overflow:hidden;margin:.35rem 0}.meter span{display:block;height:100%;background:var(--accent)}
.toc{columns:2;font-size:.9rem}@media (max-width:820px){.toc{columns:1}}
`;

export function page(title: string, section: Section, body: string): string {
  const nav = NAV.map((n) => `<a href="${n.href}"${n.section === section ? ' aria-current="page"' : ''}>${esc(n.label)}</a>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - Research Radar</title><style>${CSS}</style></head><body>
<header><nav aria-label="Sections"><strong>Research Radar</strong>${nav}</nav></header>
<main>${body}</main></body></html>`;
}

export function haltBanner(halt: string | null): string {
  return halt === null
    ? '<div class="banner good" role="status">Paid calls allowed: no unreviewed overage.</div>'
    : `<div class="banner bad" role="alert"><strong>Paid calls halted.</strong> ${esc(halt)} <a href="/config#review">Review it</a></div>`;
}
