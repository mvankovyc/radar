import { formatMicros } from '../budget/ledger.ts';
import type { LabReport } from './lab-report.ts';
import { mdLink, mdProse } from './markdown.ts';

/** Markdown for the Sunday Claude Code lesson, derived only from the structured record. */

const STATUS_LINE: Record<LabReport['status'], string> = {
  published: 'Published: theory and lab; every statement shown was checked against the documentation, and the lab passed every safety check',
  partial: 'Partial: the theory is published; the lab is not',
  insufficient_evidence: 'No lesson this week: too few statements could be verified against the documentation',
  source_unavailable: 'No lesson this week: the documentation pages for this lesson could not be read',
  no_input: 'No lesson this week',
};

const OUTCOME: Record<string, string> = { fetched: 'fetched', not_modified: 'unchanged since the last fetch', stored_copy: 'stored copy', unavailable: 'unavailable' };
const LANG: Record<string, string> = { json: 'json', md: 'markdown', txt: 'text', ts: 'ts', js: 'js' };

/** A code fence longer than any backtick run inside the content, so model text cannot close it. */
function fenced(content: string, lang: string): string[] {
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return [`${fence}${lang}`, content.replace(/\r\n?/g, '\n'), fence];
}

export function renderLabMarkdown(r: LabReport): string {
  const out: string[] = [];
  const { lesson, theory, lab } = r;
  const pageLinks = r.documentation.pages.map((p) => mdLink(p.title, p.url)).join(', ');
  out.push(`# Sunday Lab: ${r.slotDate}${lesson === null ? '' : ` · Lesson ${String(lesson.number)} of ${String(lesson.total)}: ${mdProse(lesson.title)}`}`, '');
  out.push(`Status: ${STATUS_LINE[r.status]}.${r.statusReason === null ? '' : ` ${mdProse(r.statusReason)}.`}`);
  if (lesson !== null) {
    out.push('', `*Level ${String(lesson.level)} · ${mdProse(lesson.levelTitle)}${lesson.chosenBy === 'user' ? ' (lesson chosen with --lesson)' : ''}. Built only from the Claude Code documentation${r.documentation.asOf === null ? '' : ` as of ${r.documentation.asOf}`}${pageLinks === '' ? '' : `: ${pageLinks}`}.*`);
  }
  if (r.llm.synthetic) out.push('', '> Generated with the offline mock model: the text is extracted from the documentation fixture, not written by a model.');
  out.push('');

  if (theory !== null) {
    const labPart = lab === null ? '' : `, lab ${String(lab.labMinutes)}`;
    out.push(lab === null
      ? `**Time:** about ${String(theory.minutes)} minutes.`
      : `**Progress:** not started (update with \`npm run radar -- lab --id ${lab.labId} --status in_progress\`). **Time:** about ${String(lab.totalMinutes)} minutes (theory ${String(theory.minutes)}${labPart}).`, '');
    out.push(`## Part 1: Theory (about ${String(theory.minutes)} minutes)`, '', `### ${mdProse(theory.title)}`, '', mdProse(theory.summary), '');
    out.push('**You will learn to:**', '', ...theory.objectives.map((o) => `- ${mdProse(o)}`), '');
    for (const part of theory.parts) {
      out.push(`### ${mdProse(part.heading)}`, '');
      for (const p of part.paragraphs) {
        const label = p.kind === 'example' ? '*Example (made up for this lesson):* ' : p.kind === 'explanation' ? '*In other words:* ' : '';
        const src = [...new Set(p.sources.map((s) => `${s.page} › ${s.heading}`))].map(mdProse).join('; ');
        out.push(`${label}${mdProse(p.text)} *(${src})*`, '');
      }
    }
    if (theory.readNext.length > 0) {
      out.push('### Read in the documentation', '', '*About 10 minutes: the sections this lesson is built on.*', '');
      for (const n of theory.readNext) out.push(`- ${mdLink(n.page, n.url)}: ${n.headings.map((h) => `“${mdProse(h)}”`).join(', ')}`);
      out.push('');
    }
    if (theory.selfCheck.length > 0) {
      out.push('### Self-check', '', '*About 5 minutes: answer first, then compare.*', '');
      theory.selfCheck.forEach((q, i) => {
        out.push(`${String(i + 1)}. ${mdProse(q.question)}`);
        out.push(`   Answer: ${mdProse(q.answer)} *(${[...new Set(q.sources.map((s) => `${s.page} › ${s.heading}`))].map(mdProse).join('; ')})*`);
      });
      out.push('');
    }
  }

  if (lab !== null) {
    out.push(`## Part 2: Lab (about ${String(lab.labMinutes)} minutes)`, '', `### ${mdProse(lab.title)}`, '', mdProse(lab.summary), '');
    out.push('*Do this in a new empty folder with Claude Code. Nothing here is run by the radar; read each prompt before you send it.*', '');
    out.push('**Objectives:**', '', ...lab.objectives.map((o) => `- ${mdProse(o)}`), '');
    if (lab.prerequisites.length > 0) out.push('**Before you start:**', '', ...lab.prerequisites.map((p) => `- ${mdProse(p)}`), '');
    out.push('**Setup:**', '', ...lab.setup.map((p) => `- ${mdProse(p)}`), '');
    if (lab.files.length > 0) {
      out.push('**Files to create in the folder:**', '');
      for (const f of lab.files) out.push(`\`${f.path}\`: ${mdProse(f.purpose)}`, '', ...fenced(f.content, LANG[f.format] ?? 'text'), '');
    }
    lab.steps.forEach((s, i) => {
      out.push(`### Step ${String(i + 1)}: ${mdProse(s.title)} (${String(s.minutes)} min)`, '', mdProse(s.instructions), '');
      if (s.prompt !== null) out.push('Type in Claude Code:', '', ...fenced(s.prompt, 'text'), '');
      out.push(`**Expected:** ${mdProse(s.expected)}`, '', `**Check:** ${mdProse(s.check)}`, '');
    });
    out.push('### Done when', '', ...lab.acceptanceCriteria.map((a) => `- [ ] ${mdProse(a.text)}${a.metric === null ? '' : ` (\`${a.metric}\`)`}`), '');
    out.push('| Measure | Definition | Target |', '|---|---|---|', ...lab.metrics.map((m) => `| \`${m.name}\` | ${mdProse(m.definition)} | ${mdProse(m.target)} |`), '');
    out.push(`*Record what you measured with \`npm run radar -- lab --id ${lab.labId} --metric NAME --value V\`.*`, '');
    if (lab.pitfalls.length > 0) out.push('### Pitfalls', '', ...lab.pitfalls.map((p) => `- ${mdProse(p)}`), '');
    if (lab.stretch !== null) out.push('### Stretch (optional)', '', mdProse(lab.stretch), '');
    out.push('### What the documentation says (verified)', '');
    for (const d of lab.docClaims) out.push(`- ${mdProse(d.text)} *(${[...new Set(d.sources.map((s) => `${s.page} › ${s.heading}`))].map(mdProse).join('; ')})*`);
    out.push('');
  } else if (theory !== null) {
    out.push('## Part 2: Lab', '', `Not available this week: ${mdProse(r.labOutcome.reason ?? r.labOutcome.status.replace(/_/g, ' '))}. Rerun later with \`npm run radar -- sunday-lab --force\`.`, '');
  }

  if (r.documentation.pages.length > 0) {
    out.push('## Sources', '');
    for (const p of r.documentation.pages) {
      out.push(`- ${mdLink(p.title, p.url)} · ${OUTCOME[p.outcome] ?? p.outcome}${p.retrievedAt === null ? '' : ` · retrieved ${p.retrievedAt.slice(0, 10)}`}${p.contentHash === null ? '' : ` · content ${p.contentHash.slice(0, 12)}`}${p.note === null ? '' : ` · ${mdProse(p.note)}`}`);
    }
    out.push('');
  }

  out.push('## Run details', '');
  out.push(`- Documentation index: ${OUTCOME[r.documentation.index.outcome] ?? r.documentation.index.outcome}${r.documentation.index.note === null ? '' : ` (${mdProse(r.documentation.index.note)})`}`);
  for (const p of r.documentation.pages) {
    out.push(`- ${mdProse(p.title)}: ${String(p.sectionsUsed)} section(s) used${p.sectionsNotUsed.length === 0 ? '' : `; not used (beyond the lesson's text limit): ${p.sectionsNotUsed.slice(0, 12).map(mdProse).join(', ')}${p.sectionsNotUsed.length > 12 ? ` and ${String(p.sectionsNotUsed.length - 12)} more` : ''}`}`);
  }
  out.push(`- Lab: ${r.labOutcome.status.replace(/_/g, ' ')}${r.labOutcome.reason === null ? '' : ` (${mdProse(r.labOutcome.reason)})`}${r.labOutcome.correctedFor === null ? '' : `; one correction for ${r.labOutcome.correctedFor.join(', ')}`}`);
  if (r.safety.length > 0) {
    out.push('', 'Lab checks (code):', '', ...r.safety.map((c) => `- ${c.passed ? 'pass' : 'FAIL'} · ${c.name} (${c.kind}): ${mdProse(c.detail)}`));
  }
  if (r.omissions.length > 0 || r.warnings.length > 0) out.push('');
  for (const o of r.omissions) out.push(`- Omitted ${mdProse(o.ref)}: ${mdProse(o.reason)}`);
  for (const w of r.warnings) out.push(`- Warning: ${mdProse(w)}`);
  const u = r.usageSummary;
  out.push('', `Model calls ${String(u.paidCalls)} (+${String(u.cacheHits)} cached); committed ${formatMicros(u.committedCostMicros)} (${u.pricing} pricing); month to date ${formatMicros(u.monthToDateCommittedMicros)}. Models: ${Object.entries(r.llm.models).map(([k, v]) => `${k} ${mdProse(v)}`).join(', ')}.`);
  return `${out.join('\n')}\n`;
}
