import { useCallback, useEffect, useState } from 'react';
import {
  expensesSchema, haltSchema, indexSchema, labsSchema, manifestSchema,
  type SiteExpenses, type SiteHalt, type SiteIndex, type SiteLabs, type SiteManifest,
} from '../../src/hosting/site-schema.ts';
import type { RadarDb } from './data/db.ts';
import { readConnection, readFile, sync, SyncError, type Connection } from './data/sync.ts';
import { href, parseRoute, type Route } from './route.ts';
import { ConfigView } from './screens/Config.tsx';
import { HomeView } from './screens/Home.tsx';
import { SectionView } from './screens/Section.tsx';
import { SettingsView, SetupView } from './screens/Setup.tsx';

export interface Loaded {
  manifest: SiteManifest | null;
  index: SiteIndex | null;
  expenses: SiteExpenses | null;
  halt: SiteHalt | null;
  labs: SiteLabs | null;
}

const EMPTY: Loaded = { manifest: null, index: null, expenses: null, halt: null, labs: null };

async function loadAll(db: RadarDb): Promise<Loaded> {
  const [manifest, index, expenses, halt, labs] = await Promise.all([
    readFile(db, 'manifest.json', manifestSchema), readFile(db, 'index.json', indexSchema), readFile(db, 'expenses.json', expensesSchema),
    readFile(db, 'halt.json', haltSchema), readFile(db, 'labs.json', labsSchema),
  ]);
  return { manifest, index, expenses, halt, labs };
}

const NAV: { route: Route; label: string; key: string }[] = [
  { route: { name: 'home' }, label: 'Home', key: 'home' },
  { route: { name: 'section', section: 'daily', date: null, revision: null }, label: 'Daily', key: 'daily' },
  { route: { name: 'section', section: 'deep-dive', date: null, revision: null }, label: 'Wednesday', key: 'deep-dive' },
  { route: { name: 'section', section: 'saturday', date: null, revision: null }, label: 'Saturday', key: 'saturday' },
  { route: { name: 'section', section: 'sunday', date: null, revision: null }, label: 'Sunday', key: 'sunday' },
  { route: { name: 'config' }, label: 'Config', key: 'config' },
];

function navKey(r: Route): string {
  return r.name === 'section' ? r.section : r.name;
}

export function App({ db }: { db: RadarDb }) {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  const [conn, setConn] = useState<Connection | null | undefined>(undefined);
  const [data, setData] = useState<Loaded>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'good' | 'bad'; text: string } | null>(null);

  useEffect(() => {
    const on = () => { setRoute(parseRoute(window.location.hash)); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', on);
    return () => { window.removeEventListener('hashchange', on); };
  }, []);

  const refresh = useCallback(async (c: Connection) => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await sync(db, c);
      setData(await loadAll(db));
      setMessage({ kind: 'good', text: r.fetched === 0 ? 'Up to date.' : `Updated: ${String(r.fetched)} file(s) downloaded.` });
    } catch (e) {
      setMessage({ kind: 'bad', text: e instanceof SyncError ? e.message : 'Download failed.' });
    } finally {
      setBusy(false);
    }
  }, [db]);

  useEffect(() => {
    void (async () => {
      const c = await readConnection(db);
      setConn(c);
      setData(await loadAll(db));
      if (c !== null && navigator.onLine) await refresh(c);
    })();
  }, [db, refresh]);

  if (conn === undefined) return <main><p className="muted">Loading...</p></main>;
  if (conn === null) {
    return <SetupView db={db} onConnected={(c) => { setConn(c); void refresh(c); }} message={message} />;
  }

  const current = navKey(route);
  let body;
  switch (route.name) {
    case 'home': body = <HomeView data={data} />; break;
    case 'section': body = <SectionView db={db} data={data} route={route} />; break;
    case 'config': body = <ConfigView data={data} />; break;
    case 'settings': body = <SettingsView db={db} conn={conn} data={data} onForget={() => { setConn(null); setData(EMPTY); }} />; break;
    case 'missing': body = <><h1>Not found</h1><p><a href="#/">Home</a></p></>;
  }

  return (
    <>
      <header>
        <div className="bar">
          <strong>Research Radar</strong>
          <button type="button" className="secondary small-btn" disabled={busy} onClick={() => { void refresh(conn); }}>{busy ? 'Updating...' : 'Refresh'}</button>
          <a href="#/settings" aria-label="Settings" className="gear">Settings</a>
        </div>
        <nav aria-label="Sections">
          {NAV.map((n) => <a key={n.key} href={href(n.route)} aria-current={n.key === current ? 'page' : undefined}>{n.label}</a>)}
        </nav>
      </header>
      <main>
        {message !== null && <div className={`banner ${message.kind}`} role={message.kind === 'bad' ? 'alert' : 'status'}>{message.text}</div>}
        {body}
        {data.manifest !== null && <p className="muted small foot">Data generated {data.manifest.generatedAt.slice(0, 16).replace('T', ' ')} UTC{data.manifest.stateSequence === null ? '' : ` · database copy ${String(data.manifest.stateSequence)}`}{data.manifest.source === 'fixture' ? ' · synthetic test data' : ''}</p>}
      </main>
    </>
  );
}
