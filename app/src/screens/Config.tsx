import { useState } from 'react';
import type { Loaded } from '../App.tsx';
import { formatMicros, utc } from '../format.ts';
import { HaltBanner } from './parts.tsx';

export function ConfigView({ data }: { data: Loaded }) {
  const e = data.expenses;
  const [monthIdx, setMonthIdx] = useState(0);
  if (e === null) return <><h1>Configuration</h1><p className="muted">No data on this phone yet. Tap Refresh.</p></>;
  const m = e.months[Math.min(monthIdx, e.months.length - 1)] ?? e.months[0];
  if (m === undefined) return null;
  const cap = m.monthlyCapMicros;
  const pct = cap === 0 ? 0 : Math.min(100, Math.round((m.usage.committedCostMicros / cap) * 100));
  const halt = data.halt;

  return (
    <>
      <h1>Configuration</h1>
      <HaltBanner halt={halt} />

      <h2>Expenses</h2>
      {e.months.length > 1 && (
        <div className="revs" aria-label="Months">
          {e.months.map((x, i) => i === monthIdx ? <span className="cur" key={x.month}>{x.month}</span>
            : <button type="button" className="secondary small-btn" key={x.month} onClick={() => { setMonthIdx(i); }}>{x.month}</button>)}
        </div>
      )}
      <div className="card">
        <p className="tight">{m.month}: committed <strong>{formatMicros(m.usage.committedCostMicros)}</strong> of the monthly cap {formatMicros(cap)} ({pct}%)</p>
        <div className="meter" role="img" aria-label={`${String(pct)}% of the monthly cap`}><span style={{ width: `${String(pct)}%` }} /></div>
        <p className="small muted tight">Actual {formatMicros(m.usage.actualCostMicros)} · {m.usage.requests} paid call(s) · {m.usage.uncertain} uncertain · {m.usage.overages} overage(s). Mock runs are free and not counted.</p>
      </div>
      {m.byWorkflow.length === 0 ? <p className="muted">No paid calls in {m.month}.</p> : (
        <>
          <h3>By workflow</h3>
          <div className="table"><table><thead><tr><th>Workflow</th><th className="num">Runs</th><th className="num">Calls</th><th className="num">Committed</th><th className="num">Cap/run</th></tr></thead>
            <tbody>{m.byWorkflow.map((w) => <tr key={w.workflowId}><td>{w.workflowId}</td><td className="num">{w.runs}</td><td className="num">{w.calls}</td><td className="num">{formatMicros(w.committedMicros)}</td><td className="num">{w.capPerRunMicros === null ? '-' : formatMicros(w.capPerRunMicros)}</td></tr>)}</tbody></table></div>
        </>
      )}
      {m.byModel.length > 0 && (
        <>
          <h3>By model</h3>
          <div className="table"><table><thead><tr><th>Model</th><th className="num">Calls</th><th className="num">Tokens in / out</th><th className="num">Committed</th></tr></thead>
            <tbody>{m.byModel.map((x) => <tr key={x.model}><td>{x.model}</td><td className="num">{x.calls}</td><td className="num">{x.inputTokens.toLocaleString('en-US')} / {x.outputTokens.toLocaleString('en-US')}</td><td className="num">{formatMicros(x.committedMicros)}</td></tr>)}</tbody></table></div>
        </>
      )}

      <h2>Halt and review ({halt?.open.length ?? 0})</h2>
      {halt === null || halt.open.length === 0 ? <p className="muted">Nothing needs review. An overage (charged more than reserved) halts all paid calls until it is reviewed; an uncertain call keeps its reservation until it is settled.</p> : (
        <>
          {halt.open.map((i) => (
            <section className="card" key={i.row.id}>
              <div className={`kind ${i.kind}`}>{i.kind === 'overage' ? 'OVERAGE - HALTS PAID CALLS' : 'UNCERTAIN'}</div>
              <dl>
                <dt>Ledger id</dt><dd><code>{i.row.id}</code></dd>
                <dt>Created</dt><dd>{utc(i.row.createdAt)}</dd>
                <dt>Workflow / role</dt><dd>{i.row.workflowId} / {i.row.roleId}</dd>
                <dt>Model</dt><dd>{i.row.provider} {i.row.model}</dd>
                <dt>Reserved</dt><dd>{formatMicros(i.row.reservedMicros)}</dd>
                {i.row.actualMicros !== null && <><dt>Actual</dt><dd>{formatMicros(i.row.actualMicros)}</dd></>}
                {i.excessMicros !== null && <><dt>Excess</dt><dd>{formatMicros(i.excessMicros)}</dd></>}
                <dt>Note</dt><dd>{i.row.note ?? '-'}</dd>
              </dl>
            </section>
          ))}
          <p className="small muted">To release or settle: in the content repository on GitHub, Actions &gt; Budget review &gt; Run workflow, with the ledger id above and a note (it runs the same checks as <code>radar budget</code>). Buttons in this app come in the next step.</p>
        </>
      )}
      {halt !== null && halt.history.length > 0 && (
        <>
          <h3>Your actions</h3>
          <div className="table"><table><thead><tr><th>When</th><th>Action</th><th>Via</th><th>Note</th></tr></thead>
            <tbody>{halt.history.map((h) => <tr key={`${h.ledgerId}-${h.action}`}><td>{utc(h.createdAt)}</td><td>{h.action}</td><td>{h.via}</td><td>{h.note}</td></tr>)}</tbody></table></div>
        </>
      )}

      <h2>Settings</h2>
      <div className="card"><dl>
        <dt>Live paid calls</dt><dd>{e.liveEnabled ? 'enabled' : 'disabled (budget.liveEnabled is false)'}</dd>
        <dt>Database</dt><dd>{e.hostingMode}</dd>
      </dl></div>
      <h3>Caps per run</h3>
      <div className="table"><table><thead><tr><th>Workflow</th><th className="num">Cost cap</th><th className="num">Calls</th><th className="num">Deadline</th></tr></thead>
        <tbody>{e.caps.map((c) => <tr key={c.workflowId}><td>{c.workflowId}</td><td className="num">{formatMicros(c.capMicros)}</td><td className="num">{c.maxRequests}</td><td className="num">{c.deadlineSeconds} s</td></tr>)}</tbody></table></div>
      <h3>Schedule</h3>
      <div className="table"><table><thead><tr><th>Workflow</th><th>Scheduled</th><th>Days</th><th>Time</th></tr></thead>
        <tbody>{e.schedules.map((s) => <tr key={s.workflowId}><td>{s.workflowId}</td><td>{s.enabled ? 'enabled' : 'disabled'}</td><td>{s.days}</td><td>{s.time}</td></tr>)}</tbody></table></div>
    </>
  );
}
