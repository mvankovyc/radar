import { useState, type FormEvent } from 'react';
import type { Loaded } from '../App.tsx';
import type { RadarDb } from '../data/db.ts';
import { forget, saveConnection, SyncError, type Connection } from '../data/sync.ts';

export function SetupView({ db, onConnected, message }: { db: RadarDb; onConnected: (c: Connection) => void; message: { kind: 'good' | 'bad'; text: string } | null }) {
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await saveConnection(db, { repo, token });
      onConnected({ repo: repo.trim(), token: token.trim() });
    } catch (err) {
      setError(err instanceof SyncError ? err.message : 'Could not save.');
    }
  };
  return (
    <main>
      <h1>Research Radar</h1>
      {message !== null && <div className={`banner ${message.kind}`}>{message.text}</div>}
      <div className="card">
        <p>Connect the private content repository once. Reports are then kept on this phone and readable offline.</p>
        <form onSubmit={(e) => { void submit(e); }}>
          <label>Content repository (owner/name)<br /><input type="text" name="repo" autoComplete="off" autoCapitalize="none" spellCheck={false} value={repo} onChange={(e) => { setRepo(e.target.value); }} required /></label>
          <label>GitHub token<br /><input type="password" name="token" autoComplete="off" value={token} onChange={(e) => { setToken(e.target.value); }} required /></label>
          {error !== null && <div className="banner bad" role="alert">{error}</div>}
          <div className="buttons"><button type="submit">Connect and download</button></div>
        </form>
      </div>
      <details className="card">
        <summary>How to make the token</summary>
        <ol className="small">
          <li>GitHub &gt; Settings &gt; Developer settings &gt; Personal access tokens &gt; Fine-grained tokens &gt; Generate new token.</li>
          <li>Repository access: <strong>Only select repositories</strong>, the content repository only.</li>
          <li>Permissions: <strong>Contents: Read-only</strong>. Nothing else.</li>
          <li>Pick an expiry date; when it expires, make a new one and connect again.</li>
        </ol>
        <p className="small muted">The token stays on this phone (browser storage of this app) and is sent only to api.github.com. Anyone who can unlock this phone and open the app can read the reports.</p>
      </details>
    </main>
  );
}

export function SettingsView({ db, conn, data, onForget }: { db: RadarDb; conn: Connection; data: Loaded; onForget: () => void }) {
  const files = data.manifest?.files.length ?? 0;
  return (
    <>
      <h1>Settings</h1>
      <div className="card"><dl>
        <dt>Repository</dt><dd><code>{conn.repo}</code></dd>
        <dt>Token</dt><dd>stored on this phone (ends ...{conn.token.slice(-4)})</dd>
        <dt>Data</dt><dd>{data.manifest === null ? 'not downloaded yet' : `${String(files)} files, generated ${data.manifest.generatedAt.slice(0, 16).replace('T', ' ')} UTC (${data.manifest.source})`}</dd>
      </dl></div>
      <div className="card">
        <p className="small">Disconnect removes the token and every downloaded report from this phone.</p>
        <div className="buttons"><button type="button" className="secondary" onClick={() => { if (window.confirm('Remove the token and all reports from this phone?')) void forget(db).then(onForget); }}>Disconnect</button></div>
      </div>
    </>
  );
}
