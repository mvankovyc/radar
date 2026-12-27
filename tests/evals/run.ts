import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CASES } from './cases.ts';
import { renderEvalMarkdown, runEvals } from './runner.ts';

/**
 * `npm run eval`: offline evaluation (fixtures + mock model). No network: global fetch is denied,
 * every transport is a fixture transport and every model client is the mock. Results go to
 * reports/evals/ (git-ignored) with code-generated file names. Exit 1 when any case fails.
 */
globalThis.fetch = (input: string | URL | Request): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  return Promise.reject(new Error(`Unexpected network call during evaluation: ${url}`));
};

const { results, summary } = await runEvals(CASES);
const dir = resolve(process.env.RADAR_REPORTS_DIR ?? 'reports', 'evals');
mkdirSync(dir, { recursive: true });
const stamp = summary.startedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const base = resolve(dir, `eval-${summary.datasetVersion}-${stamp}`);
writeFileSync(`${base}.json`, `${JSON.stringify({ summary, results }, null, 2)}\n`);
writeFileSync(`${base}.md`, renderEvalMarkdown(results, summary));

const o = summary.outcomes;
const lines = [
  `Evaluation ${summary.datasetVersion} (digest ${summary.datasetDigest}), offline with the mock model`,
  `deterministic ${String(o.deterministic.pass)}/${String(o.deterministic.cases)} passed; mock_contract ${String(o.mock_contract.pass)}/${String(o.mock_contract.cases)} passed; live_only ${String(o.live_only.notRun)} not run (unmeasured)`,
  `development ${String(summary.splits.development)}, held-out ${String(summary.splits.heldOut)}; critical failures: ${summary.criticalFailures.length === 0 ? 'none' : summary.criticalFailures.join(', ')}`,
  ...results.filter((r) => r.outcome === 'fail').map((r) => `  FAIL ${r.caseId}: ${r.reason}`),
  `Release readiness: not ready (${summary.releaseReadiness.reasons.join('; ')})`,
  `Written: ${base}.md`,
  `         ${base}.json`,
];
process.stdout.write(`${lines.join('\n')}\n`);
process.exitCode = summary.failed.length > 0 ? 1 : 0;
