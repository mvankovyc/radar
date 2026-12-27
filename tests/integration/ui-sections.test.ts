import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { createUiHandler, type UiResponse } from '../../src/ui/server.ts';
import { sequentialIds } from '../../src/util/hash.ts';
import type { Db } from '../../src/database/db.ts';
import type { AppConfig } from '../../src/config/load.ts';
import { labHarness } from '../lab-helpers.ts';
import { pulseHarness } from '../pulse-helpers.ts';
import { seedTypicalWeek, weeklyHarness } from '../weekly-helpers.ts';
import { testConfig } from '../helpers.ts';

const PORT = 4173;

function client(db: Db, config: AppConfig) {
  // Every harness writes under its own temporary folder; all of them sit below the OS temp dir.
  const handle = createUiHandler({ db, config, now: () => new Date('2026-12-27T12:00:00Z'), ids: sequentialIds(), port: PORT, csrfToken: 't', reportsDir: tmpdir() });
  return (url: string): UiResponse => handle({ method: 'GET', url, headers: { host: `127.0.0.1:${String(PORT)}` }, body: '' });
}

describe('UI report sections', () => {
  it('daily: list of dates, the newest report rendered, revisions and bad requests', async () => {
    const p = pulseHarness();
    await p.run();
    const get = client(p.db, p.config);
    const list = get('/daily');
    expect(list.status).toBe(200);
    expect(list.body).toContain('<h1>Daily Pulse</h1>');
    expect(list.body).toMatch(/<aside[\s\S]*2026-12-20[\s\S]*<\/aside>/);
    expect(list.body).toMatch(/<article>[\s\S]*<h1>Daily Pulse: 2026-12-20<\/h1>[\s\S]*<h2>/);
    expect(list.body).not.toContain('<!-- report');
    expect(get('/daily/2026-12-20').body).toBe(list.body);

    await p.run({ force: true }); // revision 2
    const latest = get('/daily/2026-12-20');
    expect(latest.body).toMatch(/Revisions:[\s\S]*\?rev=1[\s\S]*class="cur">2/);
    expect(get('/daily/2026-12-20?rev=1').body).toContain('(not the latest)');
    expect(get('/daily/2026-12-20?rev=9').status).toBe(404);
    expect(get('/daily/2026-12-20?rev=abc').status).toBe(400);
    expect(get('/daily/2020-01-01').status).toBe(404);
    expect(get('/daily/../../etc').status).toBe(404);
  });

  it('a stored path outside the reports directory, or a missing file, is not read', async () => {
    const p = pulseHarness();
    await p.run();
    const get = client(p.db, p.config);
    p.db.prepare(`UPDATE reports SET markdown_path = ? WHERE workflow_id = 'daily-pulse'`).run(`${process.cwd()}/README.md`);
    const outside = get('/daily');
    expect(outside.body).toContain('outside the reports directory');
    expect(outside.body).not.toContain('<article>');
    p.db.prepare(`UPDATE reports SET markdown_path = ? WHERE workflow_id = 'daily-pulse'`).run(`${tmpdir()}/radar-missing/none.md`);
    expect(get('/daily').body).toContain('the report file is missing');
  });

  it('empty sections explain how a report appears; the home page summarises all four', async () => {
    const p = pulseHarness();
    await p.run();
    const get = client(p.db, p.config);
    for (const [path, title] of [['/deep-dive', 'Wednesday Deep Dive'], ['/saturday', 'Saturday Intelligence'], ['/sunday', 'Sunday Lab']] as const) {
      const r = get(path);
      expect(r.status).toBe(200);
      expect(r.body).toContain(`No ${title} report yet`);
    }
    const home = get('/');
    expect(home.body).toMatch(/Daily Pulse<\/a><\/h2><p[^>]*><strong>2026-12-20<\/strong>/);
    expect(home.body).toContain('No report yet (Wednesdays)');
    expect(home.body).toContain('Paid calls allowed');
    expect(get('/nowhere').status).toBe(404);
  });

  it('saturday and sunday: published reports, and the lab progress panel', async () => {
    const w = weeklyHarness({ config: testConfig() });
    seedTypicalWeek(w.corpus);
    expect((await w.run()).report?.status).toBe('published');
    const lab = await labHarness(w.db, w.config).run();
    expect(lab.report?.status).toBe('published');
    const get = client(w.db, w.config);
    const sat = get('/saturday');
    expect(sat.body).toMatch(/<article>[\s\S]*<h1>/);
    expect(sat.body).toContain('Published');
    const sun = get('/sunday/2026-12-27');
    expect(sun.status).toBe(200);
    expect(sun.body).toMatch(/Your progress <span class="badge none">Not started<\/span>/);
    expect(sun.body).toContain('No results recorded yet.');
    expect(sun.body).toMatch(/<article>[\s\S]*<h2>/);
    w.db.prepare(`INSERT INTO lab_outcomes (id, lab_id, metric, value, note, recorded_at) SELECT 'o1', id, 'accuracy', '0.9 <b>', 'note', '2026-12-27T13:00:00Z' FROM labs`).run();
    const after = get('/sunday/2026-12-27');
    expect(after.body).toContain('0.9 &lt;b&gt;');
  }, 60_000);
});
