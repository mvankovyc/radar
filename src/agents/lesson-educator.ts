import { z } from 'zod';
import type { RoleDefinition } from './runner.ts';

/**
 * Technical Educator, Sunday lesson mode (docs/SUNDAY_CLAUDE_CODE.md): Part 1 of a Claude Code
 * lesson, written only from the documentation sections code supplies. Every paragraph cites the
 * sections it rests on; the Fact Checker verifies each one and code drops what is not supported.
 */

export const LESSON_THEORY_SCHEMA_VERSION = 'lesson-theory-v1';
export const MAX_THEORY_PARAGRAPHS = 12;

export interface DocSectionInput {
  id: string;
  page: string;
  heading: string;
  text: string;
}

export interface LessonContext {
  title: string;
  level: number;
  levelTitle: string;
  position: string;
}

export interface LessonEducatorInput {
  lesson: LessonContext;
  learner: string;
  minutes: number;
  previousLessons: string[];
  sections: DocSectionInput[];
  rules: string;
}

export const LESSON_LEARNER =
  'A QA engineer who writes TypeScript and is learning AI engineering at an intermediate level; new to most Claude Code features. Teach from first principles, then show how the feature is used in practice.';

export const THEORY_RULES =
  'Use only the documentation sections given. Every paragraph cites 1-3 section ids it rests on. kind doc_fact: states what the documentation says; explanation: your own clarification of a cited point (no new facts); example: an illustration you made up, labelled as such. Do not write URLs (code adds links to the pages) and do not reproduce install commands or commands that delete, overwrite or reset; point to the documentation page instead. No secrets, keys or tokens. If the sections do not explain the lesson topic, return insufficient_evidence.';

const text = (max: number) => z.string().min(1).max(max);
const sectionIds = z.array(z.string().regex(/^s\d{1,2}$/)).min(1).max(3);

export const lessonTheoryOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence']),
  title: text(100),
  summary: text(500),
  objectives: z.array(text(200)).min(2).max(4),
  parts: z.array(z.strictObject({
    heading: text(80),
    paragraphs: z.array(z.strictObject({
      id: z.string().regex(/^p\d{1,2}$/),
      kind: z.enum(['doc_fact', 'explanation', 'example']),
      text: text(700),
      sectionIds,
    })).min(1).max(4),
  })).min(2).max(6),
  readNext: z.array(z.string().regex(/^s\d{1,2}$/)).min(1).max(4),
  selfCheck: z.array(z.strictObject({ id: z.string().regex(/^q\d$/), question: text(200), answer: text(300), sectionIds })).min(2).max(4),
  missingEvidence: z.array(text(200)).max(4),
});
export type LessonTheoryOutput = z.infer<typeof lessonTheoryOutputSchema>;

const s = { type: 'string' } as const;
const sa = { type: 'array', items: s } as const;
const obj = (props: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props });
const strictJsonSchema = obj({
  status: { type: 'string', enum: ['ok', 'insufficient_evidence'] },
  title: s,
  summary: s,
  objectives: sa,
  parts: { type: 'array', items: obj({ heading: s, paragraphs: { type: 'array', items: obj({ id: s, kind: { type: 'string', enum: ['doc_fact', 'explanation', 'example'] }, text: s, sectionIds: sa }) } }) },
  readNext: sa,
  selfCheck: { type: 'array', items: obj({ id: s, question: s, answer: s, sectionIds: sa }) },
  missingEvidence: sa,
});

export const lessonEducatorRole: RoleDefinition<LessonEducatorInput, LessonTheoryOutput> = {
  roleId: 'technical-educator',
  promptFile: 'lesson-educator.md',
  schemaVersion: LESSON_THEORY_SCHEMA_VERSION,
  jsonSchema: { name: 'lesson_theory_output', schema: strictJsonSchema },
  output: lessonTheoryOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const known = new Set(input.sections.map((x) => x.id));
    const seen = new Set<string>();
    const paragraphs = output.parts.flatMap((p) => p.paragraphs);
    if (paragraphs.length > MAX_THEORY_PARAGRAPHS) errors.push(`${String(paragraphs.length)} paragraphs; at most ${String(MAX_THEORY_PARAGRAPHS)} in total`);
    for (const item of [...paragraphs, ...output.selfCheck]) {
      if (seen.has(item.id)) errors.push(`duplicate id ${item.id}`);
      seen.add(item.id);
      for (const id of item.sectionIds) if (!known.has(id)) errors.push(`${item.id}: unknown section id ${id}`);
    }
    for (const id of output.readNext) if (!known.has(id)) errors.push(`readNext: unknown section id ${id}`);
    return errors;
  },
};
