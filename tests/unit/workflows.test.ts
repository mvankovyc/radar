import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static checks of the GitHub Actions files (docs/GITHUB_HOSTING.md): actions pinned to full commit
 * SHAs, explicit least-privilege permissions, schedules only on the four report workflows (user
 * decision 2026-12-27), and no workflow input or
 * variable expanded inside a shell script (they reach scripts only through env, which is safe).
 */

const FILES = [
  ...readdirSync('hosting/content-template/.github/workflows').map((f) => join('hosting/content-template/.github/workflows', f)),
  ...readdirSync('.github/workflows').map((f) => join('.github/workflows', f)),
].filter((f) => f.endsWith('.yml'));

/** The lines of each `run: |` block (and one-line `run:` values). */
function runScripts(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(line);
    if (m === null) continue;
    const indent = (m[1] ?? '').length;
    if (indent <= 2 && !line.includes('- run:')) continue; // a job named run, not a step script
    if (m[2] !== '|' && m[2] !== '') { out.push(m[2] ?? ''); continue; }
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j] ?? '';
      if (next.trim() !== '' && next.search(/\S/) <= indent) break;
      out.push(next);
    }
  }
  return out;
}

/** The report workflows that run on a schedule, with their UTC times (docs/GITHUB_HOSTING.md). */
const SCHEDULED: Record<string, string> = { 'daily.yml': '0 6 * * *', 'wednesday.yml': '30 6 * * 3', 'saturday.yml': '0 7 * * 6', 'sunday.yml': '0 7 * * 0' };

describe('GitHub Actions workflows', () => {
  it('exist: the shared run, four workflows, health, and the Pages publish', () => {
    expect(FILES.map((f) => f.split(/[\\/]/).pop()).sort()).toEqual(['budget.yml', 'daily.yml', 'health.yml', 'pages.yml', 'run.yml', 'saturday.yml', 'sunday.yml', 'wednesday.yml']);
  });

  for (const file of FILES) {
    it(`${file}: pinned actions, explicit permissions, schedule only where allowed, no expressions in scripts`, () => {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/uses:\s*(\S+)/g)) {
        const ref = m[1] ?? '';
        if (ref.startsWith('./')) continue;
        expect(ref, `${file}: ${ref}`).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9._/-]+@[0-9a-f]{40}$/);
      }
      expect(text).toMatch(/^permissions:\s*\n\s+contents: read/m);
      const name = file.split(/[\\/]/).pop() ?? '';
      if (SCHEDULED[name] === undefined) expect(text).not.toMatch(/^\s*schedule:/m);
      else {
        // One fixed weekly or daily time; a scheduled start has no inputs and runs live.
        expect(text).toMatch(new RegExp(`^  schedule:\\n    - cron: '${SCHEDULED[name].replace(/\*/g, '\\*')}'`, 'm'));
        expect(text).toContain("mode: ${{ inputs.mode || 'live' }}");
      }
      expect(text).not.toMatch(/pull_request_target/);
      for (const line of runScripts(text)) expect(line, `${file}: ${line.trim()}`).not.toMatch(/\$\{\{/);
    });
  }

  it('the OpenAI key reaches only the run step, and only in live mode', () => {
    const text = readFileSync('hosting/content-template/.github/workflows/run.yml', 'utf8');
    const uses = text.match(/secrets\.OPENAI_API_KEY/g) ?? [];
    expect(uses).toHaveLength(1);
    expect(text).toContain("OPENAI_API_KEY: ${{ inputs.mode == 'live' && secrets.OPENAI_API_KEY || '' }}");
    expect(text).toMatch(/Save hosted database[^\n]*\n\s+id: save\n\s+if: always\(\) && steps\.pull\.outcome == 'success' && inputs\.mode == 'live'/);
    expect(text).toContain('--force-with-lease="state:$old"');
  });
});
