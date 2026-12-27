import type { Loaded } from '../App.tsx';
import { formatMicros } from '../format.ts';
import { Badge, HaltBanner } from './parts.tsx';

export function HomeView({ data }: { data: Loaded }) {
  if (data.index === null) {
    return <><h1>AI Engineering Research Radar</h1><div className="card"><p>No reports on this phone yet.</p><p className="muted small">Tap Refresh. Reports appear after the first run in the content repository.</p></div></>;
  }
  const month = data.expenses?.months[0];
  const pending = data.halt?.open.length ?? 0;
  return (
    <>
      <h1>AI Engineering Research Radar</h1>
      <HaltBanner halt={data.halt} />
      <div className="grid">
        {data.index.sections.map((s) => {
          const latest = s.reports.find((r) => r.latest);
          const dates = s.reports.filter((r) => r.latest).length;
          return (
            <section className="card" key={s.section}>
              <h2><a href={`#/${s.section}`}>{s.title}</a></h2>
              {latest === undefined ? <p className="muted">No report yet ({s.cadence}).</p> : (
                <>
                  <p className="tight"><strong>{latest.date}</strong> <Badge status={latest.status} />{latest.revision > 1 && <span className="muted small"> rev {latest.revision}</span>}</p>
                  {latest.headline !== null && <p className="tight">{latest.headline}</p>}
                  <p className="muted small tight">{dates} report date(s) · <a href={`#/${s.section}/${latest.date}`}>Read</a></p>
                </>
              )}
            </section>
          );
        })}
        <section className="card">
          <h2><a href="#/config">Configuration</a></h2>
          {month === undefined ? <p className="muted">No expense data.</p> : (
            <>
              <p className="tight">{month.month}: <strong>{formatMicros(month.usage.committedCostMicros)}</strong> of {formatMicros(month.monthlyCapMicros)} · {month.usage.requests} paid call(s)</p>
              <p className="muted small tight">Live calls {data.expenses?.liveEnabled === true ? 'enabled' : 'disabled'} · {pending === 0 ? 'nothing to review' : <a href="#/config">{pending} budget record(s) need review</a>}</p>
            </>
          )}
        </section>
      </div>
    </>
  );
}
