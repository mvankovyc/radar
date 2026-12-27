import { useEffect, useState } from 'react';
import { reportFileSchema, type ReportFile } from '../../../src/hosting/site-schema.ts';
import type { Loaded } from '../App.tsx';
import type { RadarDb } from '../data/db.ts';
import { readFile } from '../data/sync.ts';
import { utc } from '../format.ts';
import { href, type Route } from '../route.ts';
import { Badge, Markdown } from './parts.tsx';

type SectionRoute = Extract<Route, { name: 'section' }>;

function LabPanel({ lab }: { lab: NonNullable<ReportFile['lab']> }) {
  return (
    <section className="card">
      <h3>Your progress <Badge status={lab.status} /></h3>
      <p className="small">{lab.title}{lab.totalMinutes === null ? '' : ` · about ${String(lab.totalMinutes)} min`} · updated {utc(lab.updatedAt)}</p>
      {lab.outcomes.length === 0 ? <p className="muted small">No results recorded yet.</p> : (
        <div className="table"><table><thead><tr><th>Metric</th><th>Your value</th><th>Note</th></tr></thead>
          <tbody>{lab.outcomes.map((o) => <tr key={`${o.metric}-${o.recordedAt}`}><td><code>{o.metric}</code></td><td>{o.value}</td><td>{o.note ?? ''}</td></tr>)}</tbody></table></div>
      )}
    </section>
  );
}

export function SectionView({ db, data, route }: { db: RadarDb; data: Loaded; route: SectionRoute }) {
  const section = data.index?.sections.find((s) => s.section === route.section);
  const [report, setReport] = useState<ReportFile | null | 'missing'>(null);
  const dates = section?.reports.filter((r) => r.latest) ?? [];
  const date = route.date ?? dates[0]?.date ?? null;
  const ofDate = section?.reports.filter((r) => r.date === date) ?? [];
  const chosen = route.revision === null ? ofDate[0] : ofDate.find((r) => r.revision === route.revision);
  const path = chosen?.path ?? null;

  useEffect(() => {
    let live = true;
    setReport(null);
    if (path !== null) void readFile(db, path, reportFileSchema).then((r) => { if (live) setReport(r ?? 'missing'); });
    return () => { live = false; };
  }, [db, path]);

  if (section === undefined) return <><h1>Reports</h1><p className="muted">No data on this phone yet. Tap Refresh.</p></>;
  if (dates.length === 0) return <><h1>{section.title}</h1><div className="card"><p>No {section.title} report yet ({section.cadence}).</p></div></>;
  if (chosen === undefined) return <><h1>{section.title}</h1><p>No such report. <a href={`#/${section.section}`}>Show the latest</a></p></>;

  return (
    <>
      <h1>{section.title}</h1>
      <details className="dates">
        <summary><span className="date">{chosen.date}</span> <Badge status={chosen.status} /> <span className="muted small">· {dates.length} date(s): choose</span></summary>
        <ol>
          {dates.map((d) => (
            <li key={d.date}><a href={href({ name: 'section', section: section.section, date: d.date, revision: null })} aria-current={d.date === date ? 'page' : undefined}>
              <span className="date">{d.date}</span> <Badge status={d.status} />{d.revision > 1 && <span className="muted small"> rev {d.revision}</span>}
            </a></li>
          ))}
        </ol>
      </details>
      {ofDate.length > 1 && (
        <div className="revs" aria-label="Revisions"><span className="muted small">Revisions:</span>
          {[...ofDate].reverse().map((r) => r.revision === chosen.revision
            ? <span className="cur" key={r.revision}>{r.revision} <Badge status={r.status} /></span>
            : <a key={r.revision} href={href({ name: 'section', section: section.section, date: r.date, revision: r.revision })}>{r.revision} <Badge status={r.status} /></a>)}
          {chosen.revision !== ofDate[0]?.revision && <span className="muted small">(not the latest)</span>}
        </div>
      )}
      <p className="small muted"><Badge status={chosen.status} /> · revision {chosen.revision} · generated {utc(chosen.generatedAt)}</p>
      {report === null && <p className="muted">Loading...</p>}
      {report === 'missing' && <div className="banner warn" role="alert">This report is not on the phone yet. Tap Refresh.</div>}
      {report !== null && report !== 'missing' && (
        <>
          {report.lab !== null && <LabPanel lab={report.lab} />}
          {report.markdown === null
            ? <div className="banner warn" role="alert">This report cannot be shown: {report.unavailable ?? 'no text'}.</div>
            : <Markdown text={report.markdown} />}
        </>
      )}
    </>
  );
}
