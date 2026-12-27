import { describe, expect, it } from 'vitest';
import { mdLink, mdText } from '../../src/reporting/markdown.ts';
import { headline } from '../../src/ui/reports.ts';
import { inline, renderMarkdown } from '../../src/ui/markdown.ts';

describe('report markdown renderer', () => {
  it('renders the subset the report writers use', () => {
    const html = renderMarkdown([
      '<!-- report r1 rev 1 -->', '# Daily Pulse: 2026-12-25', '', 'Window text. Status: **Partial**.', '',
      '## 1. A paper', '', '*Paper · New · score 87.8*', '', '- one', '- two `code`', '', '1. first', '2. second', '',
      '> quoted', '', '| Topic | Count |', '|---|---:|', '| LLM evals | 6 |', '', '```ts', 'const a = 1 < 2;', '```',
    ].join('\n'));
    expect(html).not.toContain('report r1');
    expect(html).toContain('<h1>Daily Pulse: 2026-12-25</h1>');
    expect(html).toContain('<strong>Partial</strong>');
    expect(html).toContain('<em>Paper · New · score 87.8</em>');
    expect(html).toContain('<ul><li>one</li><li>two <code>code</code></li></ul>');
    expect(html).toContain('<ol><li>first</li><li>second</li></ol>');
    expect(html).toContain('<blockquote><p>quoted</p></blockquote>');
    expect(html).toContain('<th style="text-align:right">Count</th>');
    expect(html).toContain('<pre><code data-lang="ts">const a = 1 &lt; 2;</code></pre>');
  });

  it('never passes source text through as markup', () => {
    const html = renderMarkdown(['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', mdText('An *emphasised* <b>title</b> | with [brackets]'), '| a \\| b | c |\n|---|---|\n| x | y |'].join('\n\n'));
    expect(html).not.toMatch(/<script|<img|<b>/);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('An *emphasised* &lt;b&gt;title&lt;/b&gt; | with [brackets]');
    expect(html).toContain('<th>a | b</th>');
  });

  it('keeps only absolute http(s) links and escapes them as attributes', () => {
    expect(inline('[x](javascript:alert(1))')).not.toContain('<a');
    expect(inline('[x](data:text/html,hi)')).not.toContain('<a');
    expect(inline('[x](/relative)')).not.toContain('<a');
    expect(inline('[q](https://example.org/?a=1&b=2)')).toBe('<a href="https://example.org/?a=1&amp;b=2" rel="noopener noreferrer">q</a>');
    expect(inline('[q](https://example.org/"onmouseover="x)')).not.toMatch(/"onmouseover/);
    expect(inline(mdLink('Title [v2] *bold*', 'https://arxiv.org/abs/2612.1(2)'))).toBe('<a href="https://arxiv.org/abs/2612.1%282%29" rel="noopener noreferrer">Title [v2] *bold*</a>');
  });

  it('handles longer code fences that contain backtick runs', () => {
    const html = renderMarkdown(['````', '```', 'inner', '```', '````', 'after'].join('\n'));
    expect(html).toBe('<pre><code>```\ninner\n```</code></pre>\n<p>after</p>');
  });

  it('takes the first second-level heading as the headline', () => {
    expect(headline('# T\n\n## 1. Compare the Effects\\: x\n## 2. Other')).toBe('Compare the Effects: x');
    expect(headline('# Only a title')).toBeNull();
  });
});
