import { z } from 'zod';
import type { DocSectionInput, LessonContext } from './lesson-educator.ts';
import type { RoleDefinition } from './runner.ts';

/**
 * Lab Designer, Sunday lesson mode (docs/SUNDAY_CLAUDE_CODE.md): Part 2, a hands-on exercise of
 * about 30 minutes with Claude Code itself in a new scratch folder. Code checks safety and wording;
 * one correction call is allowed for wording-only failures. The radar never executes a lab.
 */

export const LAB_DESIGNER_SCHEMA_VERSION = 'cc-lab-design-v1';

export const LAB_RULES =
  'One lab in 3-6 timed steps adding up to 20-30 minutes, done with Claude Code in a new empty scratch folder; Claude Code is already installed and signed in. Files the learner creates use relative paths inside that folder (for example CLAUDE.md or .claude/settings.json); never the home folder, user or managed settings, or system paths. No installs, downloads, package runners or URLs; no commands that delete, overwrite, reset or force-push; no secrets, keys or .env files. Never use permission-bypass flags or modes, or allow every Bash command. Hook commands may only echo text or append to a log file in the folder. files are only inputs the learner writes by hand before asking (for example CLAUDE.md or a sample to work on); never the result a step asks Claude Code to produce, and never what the learner is meant to check. Each step says what to type into Claude Code (prompt) or do, what should happen (expected) and how to confirm it (check). Acceptance criteria name a metric or a threshold. Statements about how Claude Code behaves go in docClaims and cite section ids.';

export interface LabCheckFailure {
  name: string;
  detail: string;
}

export interface LabDesignerInput {
  lesson: LessonContext;
  learner: string;
  minutes: number;
  theory: { title: string; objectives: string[]; headings: string[] };
  previousLessons: string[];
  sections: DocSectionInput[];
  rules: string;
  /** Present only on the single correction call: the earlier design and the wording checks it failed. */
  correction: { previous: LabDesignOutput; failedChecks: LabCheckFailure[] } | null;
}

const text = (max: number) => z.string().min(1).max(max);
/** Relative path inside the scratch folder: 1-4 segments, no `..`, no drive, no leading slash or ~. */
export const LAB_FILE_PATH = /^(?:\.?[A-Za-z0-9_-][A-Za-z0-9._-]{0,40}\/){0,3}\.?[A-Za-z0-9_-][A-Za-z0-9._-]{0,40}$/;

export const labDesignOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence']),
  title: text(100),
  summary: text(400),
  objectives: z.array(text(200)).min(2).max(4),
  prerequisites: z.array(text(200)).max(4),
  setup: z.array(text(200)).min(1).max(4),
  steps: z.array(z.strictObject({
    title: text(80),
    minutes: z.int().min(2).max(15),
    instructions: text(600),
    prompt: text(500).nullable(),
    expected: text(300),
    check: text(200),
  })).min(3).max(6),
  files: z.array(z.strictObject({
    path: z.string().regex(LAB_FILE_PATH),
    format: z.enum(['md', 'json', 'txt', 'ts', 'js']),
    purpose: text(200),
    content: text(1500),
  })).max(3),
  metrics: z.array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/), definition: text(200), target: text(80) })).min(1).max(3),
  acceptanceCriteria: z.array(z.strictObject({ text: text(200), metric: z.string().nullable() })).min(2).max(5),
  pitfalls: z.array(text(200)).max(4),
  stretch: text(300).nullable(),
  docClaims: z.array(z.strictObject({ id: z.string().regex(/^d\d$/), text: text(300), sectionIds: z.array(z.string().regex(/^s\d{1,2}$/)).min(1).max(3) })).min(1).max(4),
  missingEvidence: z.array(text(200)).max(4),
});
export type LabDesignOutput = z.infer<typeof labDesignOutputSchema>;

const s = { type: 'string' } as const;
const sa = { type: 'array', items: s } as const;
const ns = { type: ['string', 'null'] } as const;
const obj = (props: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props });
const strictJsonSchema = obj({
  status: { type: 'string', enum: ['ok', 'insufficient_evidence'] },
  title: s,
  summary: s,
  objectives: sa,
  prerequisites: sa,
  setup: sa,
  steps: { type: 'array', items: obj({ title: s, minutes: { type: 'integer' }, instructions: s, prompt: ns, expected: s, check: s }) },
  files: { type: 'array', items: obj({ path: s, format: { type: 'string', enum: ['md', 'json', 'txt', 'ts', 'js'] }, purpose: s, content: s }) },
  metrics: { type: 'array', items: obj({ name: s, definition: s, target: s }) },
  acceptanceCriteria: { type: 'array', items: obj({ text: s, metric: ns }) },
  pitfalls: sa,
  stretch: ns,
  docClaims: { type: 'array', items: obj({ id: s, text: s, sectionIds: sa }) },
  missingEvidence: sa,
});

export const labDesignerRole: RoleDefinition<LabDesignerInput, LabDesignOutput> = {
  roleId: 'lab-designer',
  promptFile: 'lab-designer.md',
  schemaVersion: LAB_DESIGNER_SCHEMA_VERSION,
  jsonSchema: { name: 'lab_designer_output', schema: strictJsonSchema },
  output: labDesignOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const known = new Set(input.sections.map((x) => x.id));
    const seen = new Set<string>();
    for (const c of output.docClaims) {
      if (seen.has(c.id)) errors.push(`duplicate doc claim id ${c.id}`);
      seen.add(c.id);
      for (const id of c.sectionIds) if (!known.has(id)) errors.push(`${c.id}: unknown section id ${id}`);
    }
    const metricNames = new Set(output.metrics.map((m) => m.name));
    for (const a of output.acceptanceCriteria) if (a.metric !== null && !metricNames.has(a.metric)) errors.push(`acceptance criterion names unknown metric ${a.metric}`);
    const paths = new Set<string>();
    for (const f of output.files) {
      if (paths.has(f.path)) errors.push(`duplicate file path ${f.path}`);
      paths.add(f.path);
    }
    return errors;
  },
};
