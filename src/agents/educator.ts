import { z } from 'zod';
import type { RoleDefinition } from './runner.ts';

export const EDUCATOR_SCHEMA_VERSION = 'technical-lesson-v2';

export const LESSON_SECTIONS = ['problem', 'prior_approaches', 'innovation', 'mechanism', 'methodology', 'results', 'critique', 'artifacts', 'implications'] as const;
export type LessonSection = (typeof LESSON_SECTIONS)[number];

export const LEARNER_PROFILE = 'QA / test engineer working in TypeScript; intermediate AI engineering; about 30 minutes for this lesson including reading the paper sections it cites.';

export interface EducatorInput {
  paper: { title: string; access: string };
  learner: string;
  /** Verified claims only (ids a*, r*). */
  claims: { id: string; section: string; kind: string; text: string }[];
}

const idList = (max: number) => z.array(z.string()).min(1).max(max);

export const educatorOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence', 'invalid_input']),
  // Schema bounds sit above the prompt's stated limits, so a slight overshoot is not a repair.
  takeaway: z.strictObject({ text: z.string().min(1).max(700), claimIds: idList(10) }),
  prerequisites: z.array(z.strictObject({ term: z.string().min(1).max(60), explanation: z.string().min(1).max(280), claimIds: idList(3) })).max(3),
  sections: z.array(z.strictObject({ section: z.enum(LESSON_SECTIONS), text: z.string().min(1).max(1000), claimIds: idList(8) })).max(9),
  example: z.strictObject({ title: z.string().min(1).max(100), text: z.string().min(1).max(600), code: z.string().max(1500).nullable() }).nullable(),
  quiz: z.array(z.strictObject({ question: z.string().min(1).max(250), answer: z.string().min(1).max(350), explanation: z.string().min(1).max(350), claimIds: idList(4) })).min(3).max(5),
  readingMinutes: z.int().min(5).max(60),
});
export type EducatorOutput = z.infer<typeof educatorOutputSchema>;

const ids = { type: 'array', items: { type: 'string' } };
const strictJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'takeaway', 'prerequisites', 'sections', 'example', 'quiz', 'readingMinutes'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence', 'invalid_input'] },
    takeaway: { type: 'object', additionalProperties: false, required: ['text', 'claimIds'], properties: { text: { type: 'string' }, claimIds: ids } },
    prerequisites: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['term', 'explanation', 'claimIds'], properties: { term: { type: 'string' }, explanation: { type: 'string' }, claimIds: ids } },
    },
    sections: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['section', 'text', 'claimIds'], properties: { section: { type: 'string', enum: [...LESSON_SECTIONS] }, text: { type: 'string' }, claimIds: ids } },
    },
    example: {
      anyOf: [
        { type: 'object', additionalProperties: false, required: ['title', 'text', 'code'], properties: { title: { type: 'string' }, text: { type: 'string' }, code: { type: ['string', 'null'] } } },
        { type: 'null' },
      ],
    },
    quiz: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'answer', 'explanation', 'claimIds'],
        properties: { question: { type: 'string' }, answer: { type: 'string' }, explanation: { type: 'string' }, claimIds: ids },
      },
    },
    readingMinutes: { type: 'integer' },
  },
} as const;

export const educatorRole: RoleDefinition<EducatorInput, EducatorOutput> = {
  roleId: 'technical-educator',
  promptFile: 'technical-educator.md',
  schemaVersion: EDUCATOR_SCHEMA_VERSION,
  jsonSchema: { name: 'technical_educator_output', schema: strictJsonSchema },
  output: educatorOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const known = new Set(input.claims.map((c) => c.id));
    const check = (where: string, list: string[]): void => {
      for (const id of list) if (!known.has(id)) errors.push(`${where}: unknown claim id ${id}`);
    };
    check('takeaway', output.takeaway.claimIds);
    output.prerequisites.forEach((p, i) => { check(`prerequisites[${String(i)}]`, p.claimIds); });
    const sections = new Set<string>();
    for (const s of output.sections) {
      if (sections.has(s.section)) errors.push(`duplicate section ${s.section}`);
      sections.add(s.section);
      check(`section ${s.section}`, s.claimIds);
    }
    output.quiz.forEach((q, i) => { check(`quiz[${String(i)}]`, q.claimIds); });
    if (output.example?.code !== null && output.example?.code !== undefined && /\b(eval|exec|child_process|rm -rf)\b/.test(output.example.code)) errors.push('example code must not run commands or evaluate strings');
    return errors;
  },
};
