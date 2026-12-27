import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/** File names are built from code-controlled parts only (workflow, ISO date, revision). */
export function reportPaths(rootDir: string, folder: 'daily' | 'deep-dives' | 'weekly' | 'labs', date: string, revision: number): { json: string; markdown: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(revision) || revision < 1) throw new Error('invalid report name parts');
  const dir = resolve(rootDir, folder);
  const base = revision === 1 ? date : `${date}.r${String(revision)}`;
  const json = join(dir, `${base}.json`);
  const markdown = join(dir, `${base}.md`);
  for (const p of [json, markdown]) if (!p.startsWith(dir + sep)) throw new Error('report path escapes report directory');
  return { json, markdown };
}

const STORED_NAME = /[\\/](daily|deep-dives|weekly|labs)[\\/](\d{4}-\d{2}-\d{2}(?:\.r[1-9]\d{0,3})?\.(?:md|json))$/;

/**
 * Stored report paths are absolute on the machine that wrote them (for example D:\...\reports\daily\x.md).
 * On another machine (a GitHub runner, a mirror PC) the same file sits under that machine's reports
 * folder. This rebuilds the path from the folder and file name only, both checked against the names
 * `reportPaths` makes, so the result is always inside `reportsDir`. Null when the name is not one of ours.
 */
export function relocateReportFile(stored: string, reportsDir: string): string | null {
  const m = STORED_NAME.exec(stored);
  if (m === null) return null;
  const [, folder, name] = m;
  if (folder === undefined || name === undefined) return null;
  return join(resolve(reportsDir), folder, name);
}

/** Write both files to temporaries, then rename into place; on failure nothing is left behind. */
export function writeReportFiles(paths: { json: string; markdown: string }, json: string, markdown: string): void {
  mkdirSync(resolve(paths.json, '..'), { recursive: true });
  const tmp = { json: `${paths.json}.tmp-${String(process.pid)}`, markdown: `${paths.markdown}.tmp-${String(process.pid)}` };
  try {
    writeFileSync(tmp.json, json, { flag: 'wx' });
    writeFileSync(tmp.markdown, markdown, { flag: 'wx' });
    renameSync(tmp.json, paths.json);
    renameSync(tmp.markdown, paths.markdown);
  } finally {
    rmSync(tmp.json, { force: true });
    rmSync(tmp.markdown, { force: true });
  }
}
