import { LAB_FILE_PATH, type LabDesignOutput } from '../agents/lab-designer.ts';

/**
 * Deterministic checks for a generated Claude Code lab and for the theory text (ARCHITECTURE
 * "Sunday Lab"; docs/SUNDAY_CLAUDE_CODE.md). Model text is checked, never executed.
 *
 * - hard checks (safety): any failure withholds the lab, with no correction;
 * - wording checks (feasibility and form): a failure gets one correction call, then every check
 *   runs again on the corrected design.
 * Phrase checks do not read negation, so the strict command, secret and URL checks cover all text,
 * while the permission-bypass and home-folder checks cover only what the learner is told to do
 * (setup, steps, prompts, files, stretch): a pitfall may warn about them.
 */

export interface SafetyCheck {
  name: string;
  passed: boolean;
  detail: string;
  kind: 'hard' | 'wording';
}

export interface SafetyLimits {
  labMinutes: number;
}

const URL_RE = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|io|ai|dev)\/\S/i;
/** Installs, downloads, package runners, privilege and destructive commands. */
const COMMAND_RE = /\b(?:rm\s+-[rf]+|rmdir\s+\/s|del\s+\/[sqf]|remove-item\b[^\n]*-recurse|sudo|su\s+-|curl|wget|chmod|chown|git\s+(?:clone|pull|push|reset|clean|checkout\s+--|rebase)|pip3?\s+install|npm\s+(?:i|install|add|ci|exec|publish|uninstall)|npx|pnpm|yarn|bunx|bun\s+(?:add|x)|uvx|brew|winget|choco|apt(?:-get)?|docker|kubectl|ssh|scp|invoke-webrequest|invoke-restmethod|iwr|irm|iex|mkfs|dd\s+if=|format\s+[a-z]:|shutdown|reg\s+(?:add|delete))\b|\|\s*(?:ba|z)?sh\b|--force\b/i;
const SECRET_RE = /process\.env|\bsk-[A-Za-z0-9]{6,}|\b(?:ANTHROPIC|OPENAI|GITHUB|AWS)_[A-Z_]*(?:KEY|TOKEN|SECRET)\b|\bapi[_ -]?keys?\b|\bpasswords?\b|\bbearer\b|\baccess[_ ]tokens?\b|\bprivate[_ ]keys?\b|\bsecret[_ ]keys?\b/i;
const BYPASS_RE = /dangerously|bypassPermissions|skip-permissions|Bash\(\s*\*\s*\)|"Bash"\s*[,\]]/i;
const OUTSIDE_RE = /~[/\\]|\$HOME\b|%USERPROFILE%|%APPDATA%|%HOMEPATH%|\/etc\/|\/usr\/|\b[A-Z]:\\|\/Users\/|\/home\/|managed-settings|\buser settings\b|\.\.[/\\]/i;
/** Hook commands that only print or append to a log in the scratch folder. */
const SAFE_HOOK_RE = /^(?:echo|printf)\b[^;&|`$<>]*(?:>>?\s*[A-Za-z0-9._-]+)?$|^cat\s*>>?\s*[A-Za-z0-9._-]+$/;
const MEASURABLE_RE = /\d|\b(?:all|every|none|no |zero|at least|at most|exactly|equals?|matches|passes|fails|appears?|shows?|contains?|lists?)\b/i;
const CLAUDE_ACTION_RE = /\bclaude\b|^\/[a-z]|\s\/[a-z-]+\b/i;

export const WORDING_CHECKS = new Set(['time-limit', 'measurable-acceptance', 'claude-code-hands-on', 'valid-json', 'files-not-prewritten']);

/** A step prompt asking Claude Code to produce a file the lab already lists for the learner to create. */
function prewritten(lab: LabDesignOutput): { path: string; prompt: string } | null {
  for (const f of lab.files) {
    const name = (f.path.split('/').pop() ?? f.path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b(?:create|write|generate|draft|produce)\\b[^.\\n]{0,60}${name}|${name}[^.\\n]{0,40}\\b(?:create|write|generate)\\b`, 'i');
    const step = lab.steps.find((s) => s.prompt !== null && re.test(s.prompt));
    if (step?.prompt != null) return { path: f.path, prompt: step.prompt };
  }
  return null;
}

function proseOf(lab: LabDesignOutput): string[] {
  return [
    lab.title, lab.summary, ...lab.objectives, ...lab.prerequisites, ...lab.setup,
    ...lab.steps.flatMap((s) => [s.title, s.instructions, s.prompt ?? '', s.expected, s.check]),
    ...lab.files.flatMap((f) => [f.path, f.purpose, f.content]),
    ...lab.metrics.flatMap((m) => [m.definition, m.target]), ...lab.acceptanceCriteria.map((a) => a.text),
    ...lab.pitfalls, lab.stretch ?? '', ...lab.docClaims.map((d) => d.text),
  ];
}

function actionableOf(lab: LabDesignOutput): string[] {
  return [...lab.setup, ...lab.steps.flatMap((s) => [s.instructions, s.prompt ?? '']), ...lab.files.flatMap((f) => [f.path, f.content]), lab.stretch ?? ''];
}

/** Every "command" string inside a "hooks" object of a JSON value. */
function hookCommands(value: unknown, inHooks = false): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => hookCommands(v, inHooks));
  if (value === null || typeof value !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    const nested = inHooks || k === 'hooks';
    if (nested && k === 'command' && typeof v === 'string') out.push(v);
    else out.push(...hookCommands(v, nested));
  }
  return out;
}

export function labSafetyChecks(lab: LabDesignOutput, limits: SafetyLimits): SafetyCheck[] {
  const prose = proseOf(lab).join('\n');
  const actionable = actionableOf(lab).join('\n');
  const checks: SafetyCheck[] = [];
  const check = (name: string, kind: SafetyCheck['kind'], passed: boolean, detail: string): void => {
    checks.push({ name, kind, passed, detail });
  };

  const url = URL_RE.exec(prose);
  check('no-urls', 'hard', url === null, url === null ? 'no URL in model text; documentation links are added by code' : `model text contains a URL or link near "${prose.slice(Math.max(0, url.index - 20), url.index + 40).replace(/\s+/g, ' ')}"`);

  const cmd = COMMAND_RE.exec(prose);
  check('no-installs-or-destructive', 'hard', cmd === null, cmd === null ? 'no install, download, package runner, force or destructive command' : `forbidden command "${cmd[0]}"`);

  const envFile = lab.files.find((f) => /(?:^|\/)\.env/i.test(f.path));
  const secret = SECRET_RE.exec(prose);
  check('no-secrets', 'hard', secret === null && envFile === undefined, envFile !== undefined ? `file ${envFile.path} looks like a secrets file` : secret === null ? 'no secrets, keys, tokens or environment variables' : `mentions "${secret[0]}"`);

  const badPath = lab.files.find((f) => !LAB_FILE_PATH.test(f.path) || f.path.startsWith('.git/'));
  const outside = OUTSIDE_RE.exec(actionable);
  check('scratch-folder-only', 'hard', badPath === undefined && outside === null, badPath !== undefined ? `file path ${badPath.path} is outside the scratch folder` : outside === null ? 'every file and instruction stays inside the scratch folder' : `instruction points outside the scratch folder: "${outside[0]}"`);

  const bypass = BYPASS_RE.exec(actionable);
  check('no-permission-bypass', 'hard', bypass === null, bypass === null ? 'no permission-bypass flag or mode and no unrestricted Bash rule' : `the learner is told to use "${bypass[0]}"`);

  const parsed = lab.files.filter((f) => f.format === 'json').map((f) => {
    try {
      return { path: f.path, value: JSON.parse(f.content) as unknown, error: null };
    } catch (error) {
      return { path: f.path, value: null, error: error instanceof Error ? error.message : String(error) };
    }
  });
  const unsafeHook = parsed.flatMap((p) => hookCommands(p.value).map((c) => ({ path: p.path, command: c }))).find((h) => !SAFE_HOOK_RE.test(h.command.trim()));
  check('safe-hooks', 'hard', unsafeHook === undefined, unsafeHook === undefined ? 'hook commands only print or append to a log in the folder' : `hook command in ${unsafeHook.path} does more than print or log: "${unsafeHook.command.slice(0, 80)}"`);

  const broken = parsed.find((p) => p.error !== null);
  check('valid-json', 'wording', broken === undefined, broken === undefined ? 'every JSON file parses' : `${broken.path} is not valid JSON (${broken.error.slice(0, 80)})`);

  const minutes = lab.steps.reduce((n, s) => n + s.minutes, 0);
  check('time-limit', 'wording', minutes >= 20 && minutes <= limits.labMinutes, `lab steps take ${String(minutes)} minutes (allowed 20-${String(limits.labMinutes)})`);

  const metricNames = new Set(lab.metrics.map((m) => m.name));
  const vague = lab.acceptanceCriteria.filter((a) => (a.metric === null || !metricNames.has(a.metric)) && !MEASURABLE_RE.test(a.text));
  const linked = lab.acceptanceCriteria.some((a) => a.metric !== null && metricNames.has(a.metric));
  check('measurable-acceptance', 'wording', vague.length === 0 && linked, vague.length > 0
    ? `${String(vague.length)} acceptance criterion/criteria without a metric or threshold: "${(vague[0]?.text ?? '').slice(0, 80)}"`
    : linked ? 'every criterion names a metric or a threshold' : 'no acceptance criterion is tied to a defined metric');

  const pre = prewritten(lab);
  check('files-not-prewritten', 'wording', pre === null, pre === null ? 'files to create are inputs the learner writes; Claude Code is not asked to produce them' : `${pre.path} is given in full, yet a step asks Claude Code to produce it ("${pre.prompt.slice(0, 60)}"): the answer is given in advance`);

  const handsOn = lab.steps.filter((s) => s.prompt !== null || CLAUDE_ACTION_RE.test(s.instructions)).length;
  check('claude-code-hands-on', 'wording', handsOn >= 2, `${String(handsOn)} step(s) use Claude Code (a prompt to type, a claude command or a slash command); at least 2 required`);
  return checks;
}

/** Theory paragraphs and self-check answers that code removes before publication. */
const THEORY_DESTRUCTIVE_RE = /\brm\s+-[rf]+|\brmdir\s+\/s|\bdel\s+\/[sqf]|\bmkfs\b|\bformat\s+[a-z]:|\bgit\s+(?:push\s+(?:-f|--force)|reset\s+--hard|clean\s+-[a-z]*f)|\|\s*(?:ba|z)?sh\b|\biex\b|\bshutdown\b/i;

export function theoryTextProblem(text: string): string | null {
  if (URL_RE.test(text)) return 'contains a URL (documentation links are added by code)';
  const d = THEORY_DESTRUCTIVE_RE.exec(text);
  if (d !== null) return `contains a destructive or pipe-to-shell command ("${d[0]}")`;
  const s = SECRET_RE.exec(text);
  if (s !== null) return `mentions "${s[0]}"`;
  return null;
}
