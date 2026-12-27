/**
 * Markdown to HTML for the reports this application writes (src/reporting/*-markdown.ts).
 * Report text quotes untrusted sources, so everything is HTML-escaped first; only a fixed subset is
 * turned into markup: headings, paragraphs, lists, tables, block quotes, code fences, code spans,
 * bold / italic and links. Links are kept only for absolute http(s) URLs. Raw HTML in the
 * Markdown (the report-id comment, anything else) is never passed through. Backslash escapes made
 * by `mdText` are honoured, so escaped characters never become markup.
 */

export function esc(v: unknown): string {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

const ESCAPABLE = /\\([\\`*_[\]{}()<>#+\-.!|~])/g;

/** Inline markup on one line of text (no code spans inside). */
function inlineText(raw: string): string {
  const held: string[] = [];
  const hold = (html: string): string => `\uE000${String(held.push(html) - 1)}\uE000`;
  let s = raw.replace(ESCAPABLE, (_m, c: string) => hold(esc(c)));
  s = esc(s);
  // Links: [label](url). The URL is already HTML-escaped (& -> &amp;), which is correct in an attribute.
  s = s.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (m, label: string, url: string) => {
    const plain = url.replace(/&amp;/g, '&');
    if (!/^https?:\/\/[^\s]+$/i.test(plain)) return m;
    try {
      new URL(plain);
    } catch {
      return m;
    }
    return hold(`<a href="${url}" rel="noopener noreferrer">${label}</a>`);
  });
  s = s.replace(/\*\*(?=\S)(.+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*]+?)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_(?=\S)([^_]+?)_(?!\w)/g, '$1<em>$2</em>');
  // Placeholders can nest (a link label may hold an escaped character): restore until none remain.
  for (let i = 0; i < 5 && s.includes('\uE000'); i++) s = s.replace(/\uE000(\d+)\uE000/g, (_m, n: string) => held[Number(n)] ?? '');
  return s;
}

/** Inline markup including code spans (`code`, ``code with ` inside``). */
export function inline(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const tick = raw.indexOf('`', i);
    if (tick === -1 || (tick > 0 && raw[tick - 1] === '\\')) {
      if (tick === -1) {
        out += inlineText(raw.slice(i));
        break;
      }
      out += inlineText(raw.slice(i, tick + 1));
      i = tick + 1;
      continue;
    }
    const run = /^`+/.exec(raw.slice(tick))?.[0] ?? '`';
    const close = raw.indexOf(run, tick + run.length);
    if (close === -1) {
      out += inlineText(raw.slice(i));
      break;
    }
    out += inlineText(raw.slice(i, tick));
    out += `<code>${esc(raw.slice(tick + run.length, close).replace(/^ (.*) $/, '$1'))}</code>`;
    i = close + run.length;
  }
  return out;
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\' && i + 1 < body.length) {
      cur += `${c}${body[i + 1] ?? ''}`;
      i++;
    } else if (c === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += c ?? '';
  }
  cells.push(cur.trim());
  return cells;
}

const TABLE_SEP = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let para: string[] = [];
  const flush = (): void => {
    if (para.length > 0) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    // HTML comments (report ids) are dropped; other raw HTML stays escaped text.
    if (/^<!--.*-->$/.test(trimmed)) { flush(); i++; continue; }
    if (trimmed === '') { flush(); i++; continue; }
    const fence = /^(`{3,})\s*([\w-]*)\s*$/.exec(trimmed);
    if (fence !== null) {
      flush();
      const run = fence[1] ?? '```';
      const body: string[] = [];
      i++;
      while (i < lines.length && (lines[i] ?? '').trim() !== run) body.push(lines[i++] ?? '');
      i++;
      out.push(`<pre><code${fence[2] ? ` data-lang="${esc(fence[2])}"` : ''}>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading !== null) {
      flush();
      // Report headings start at h1; the page title is the h1, so keep levels as written.
      const level = (heading[1] ?? '#').length;
      out.push(`<h${String(level)}>${inline(heading[2] ?? '')}</h${String(level)}>`);
      i++;
      continue;
    }
    if (trimmed.startsWith('|') && TABLE_SEP.test((lines[i + 1] ?? '').trim())) {
      flush();
      const head = splitRow(trimmed);
      const align = splitRow((lines[i + 1] ?? '').trim()).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : null));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) rows.push(splitRow((lines[i++] ?? '').trim()));
      const cell = (tag: string, c: string, k: number): string => `<${tag}${align[k] ? ` style="text-align:${align[k] ?? 'left'}"` : ''}>${inline(c)}</${tag}>`;
      out.push(`<div class="table"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, k) => cell('td', c, k)).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? '').trim())) body.push((lines[i++] ?? '').trim().replace(/^>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(body.join('\n'))}</blockquote>`);
      continue;
    }
    const bullet = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (bullet !== null) {
      flush();
      const ordered = /\d/.test(bullet[2] ?? '');
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i] ?? '');
        if (m !== null && /\d/.test(m[2] ?? '') === ordered && (m[1] ?? '').length < 2) {
          items.push(m[3] ?? '');
        } else if (m !== null || (/^\s{2,}\S/.test(lines[i] ?? '') && items.length > 0)) {
          // Nested or continuation line: append to the current item.
          items[items.length - 1] = `${items[items.length - 1] ?? ''}\n${(lines[i] ?? '').trim()}`;
        } else break;
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((it) => `<li>${it.split('\n').map(inline).join('<br>')}</li>`).join('')}</${tag}>`);
      continue;
    }
    para.push(trimmed);
    i++;
  }
  flush();
  return out.join('\n');
}
