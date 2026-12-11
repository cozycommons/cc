import React, { useEffect, useMemo, useRef, useState } from 'react';
import { adminRequest } from './api.js';
import Chart from './Chart.jsx';
import { Button, Input, SegmentedControl, SegmentedControlItem, Textarea } from '@/components/ui';
import { Loading, RequestError } from './AdminControls.jsx';

const blank = () => ({ title: '', sql: 'SELECT project, count(*) AS events\nFROM analytics.events\nWHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz\nAND ($3::text IS NULL OR project = $3::text)\nGROUP BY project', visualization: { type: 'table', x: 'project', y: ['events'], series: '' }, position: 0, revision: 1 });
function initialDates() {
  const end = new Date(); const start = new Date(end); start.setUTCDate(start.getUTCDate() - 29);
  return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)];
}
function QueryCard({ query, filters, onEdit, refresh, onAccessLost }) {
  const { id, sql, revision } = query;
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    const identity = JSON.stringify([sql, revision, filters]);
    setState((previous) => ({ loading: true, identity, result: previous.identity === identity ? previous.result : null }));
    adminRequest(`/queries/${id}/run`, { method: 'POST', body: filters, signal: controller.signal })
      .then((result) => { if (current) setState({ result, identity }); })
      .catch((err) => {
        if (!current || err.name === 'AbortError') return;
        if (err.status === 401 || err.status === 403) onAccessLost(err.status);
        else setState((previous) => ({ ...previous, loading: false, error: err.message }));
      });
    return () => { current = false; controller.abort(); };
  }, [id, sql, revision, filters, refresh, retry, onAccessLost]);
  return <article className="admin-panel admin-card" aria-busy={Boolean(state.loading)}>
    <header><h2>{query.title}</h2><div className="admin-card-actions">{state.loading && state.result && <span className="admin-muted" role="status">Refreshing…</span>}<Button variant="ghost" onClick={() => onEdit(query)}>Edit</Button></div></header>
    {state.error && <RequestError error={state.error} onRetry={() => setRetry((n) => n + 1)} />}
    {state.result ? <><Chart result={state.result} config={query.visualization} />{state.result.truncated && <p className="admin-muted">Results truncated</p>}</> : state.loading ? <Loading label={`Loading ${query.title}`} /> : null}
  </article>;
}
export default function Analytics({ active, onAccessLost }) {
  const [error, setError] = useState(null);
  const [queries, setQueries] = useState([]);
  const [catalog, setCatalog] = useState(null);
  const [dates, setDates] = useState(initialDates);
  const [project, setProject] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState(null);
  const [yColumns, setYColumns] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState('');
  const generation = useRef(0);
  const filters = useMemo(() => {
    const start = new Date(`${dates[0]}T00:00:00Z`);
    const end = new Date(`${dates[1]}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    if (!Number.isFinite(+start) || !Number.isFinite(+end) || end <= start || end - start > 366 * 86400000) return null;
    return { start_at: start.toISOString(), end_at: end.toISOString(), project: project || null };
  }, [dates, project]);
  function changeFilters(update) {
    generation.current++;
    setResult(null);
    setError(null);
    update();
  }
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    const options = { signal: controller.signal };
    const load = (path, update) => adminRequest(path, options).then((value) => {
      if (!controller.signal.aborted) update(value);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setLoadError(err.message);
    });
    Promise.all([load('/queries', setQueries), load('/catalog', setCatalog)])
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [active, refresh, onAccessLost]);
  const open = (query) => {
    if (busy) return;
    generation.current++;
    setDraft(structuredClone(query));
    setYColumns(query.visualization.y?.join(', ') || '');
    setResult(null);
    setError(null);
  };
  const change = (values) => { generation.current++; setError(null); setDraft((previous) => ({ ...previous, ...values })); setResult(null); };
  const visualize = (values) => change({ visualization: { ...draft.visualization, ...values } });
  const action = async (kind) => {
    const version = ++generation.current;
    setBusy(kind); setError(null);
    try {
      if (kind === 'run') {
        const data = await adminRequest('/query', { method: 'POST', body: { ...filters, sql: draft.sql } });
        if (generation.current === version) setResult(data);
      } else if (kind === 'delete') {
        await adminRequest(`/queries/${draft.id}?revision=${draft.revision}`, { method: 'DELETE' });
        setDraft(null); setRefresh((value) => value + 1);
      } else {
        const { id, title, sql, visualization, position, revision } = draft;
        const saved = await adminRequest(id ? `/queries/${id}` : '/queries', { method: id ? 'PUT' : 'POST', body: { title, sql, visualization, position, revision } });
        setDraft(saved);
        setYColumns(saved.visualization.y?.join(', ') || '');
        setRefresh((value) => value + 1);
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else if (generation.current === version) setError({ message: err.message, action: kind });
    } finally { setBusy(''); }
  };
  if (!active) return null;
  return <section aria-label="Analytics">
    {loadError && <RequestError error={loadError} onRetry={() => setRefresh((n) => n + 1)} />}
    {loading && !catalog && <Loading label="Loading analytics" />}
    <div className="admin-controls">
      <label>From<Input type="date" value={dates[0]} onChange={(event) => {
        changeFilters(() => setDates([event.target.value, dates[1]]));
      }} /></label>
      <label>To (UTC)<Input type="date" value={dates[1]} onChange={(event) => {
        changeFilters(() => setDates([dates[0], event.target.value]));
      }} /></label>
      <label>Project<select className="admin-select" value={project} onChange={(event) => changeFilters(() => setProject(event.target.value))}>
        <option value="">All projects</option>
        {['commons', 'dice', 'trips', 'crowdset', 'fantasy'].map((key) => <option key={key}>{key}</option>)}
      </select></label>
      <Button variant="outline" onClick={() => setRefresh((n) => n + 1)}>Refresh</Button>
      <Button disabled={Boolean(busy)} onClick={() => open(blank())}>New query</Button>
    </div>
    {!filters && <p className="admin-error" role="alert">Choose a date range of 1–366 days.</p>}
    {error && <RequestError error={error.message} onRetry={() => action(error.action)} />}
    {draft && <fieldset className="admin-panel admin-card admin-editor" disabled={busy === 'save' || busy === 'delete'}>
      <header><h2>{draft.id ? 'Edit query' : 'New query'}</h2>
        <Button variant="outline" disabled={Boolean(busy)} onClick={() => { generation.current++; setDraft(null); setError(null); }}>Close</Button>
      </header>
      <label>Title<Input value={draft.title} onChange={(event) => change({ title: event.target.value })} /></label>
      <label>SQL<Textarea spellCheck={false} rows={12} value={draft.sql} onChange={(event) => change({ sql: event.target.value })} /></label>
      <details className="admin-disclosure">
        <summary>Schema & parameters</summary>
        <p>$1 start · $2 end (exclusive) · $3 project (nullable)</p>
        {catalog ? catalog.views.map((view) => <p key={view.view}>
          <strong>{view.view}</strong> · {view.columns.map((col) => `${col.name} (${col.type})`).join(', ')}
        </p>) : <p>Catalog unavailable</p>}
      </details>
      <div className="admin-controls">
        <SegmentedControl aria-label="View" value={draft.visualization.type} onValueChange={(type) => visualize({ type })}>
          {['Table', 'Line', 'Bar'].map((label) => <SegmentedControlItem key={label} value={label.toLowerCase()}>{label}</SegmentedControlItem>)}
        </SegmentedControl>
        <label>X column<Input value={draft.visualization.x || ''} onChange={(event) => visualize({ x: event.target.value })} /></label>
        <label>Y columns<Input value={yColumns} onChange={(event) => {
          const value = event.target.value;
          setYColumns(value);
          visualize({ y: value.split(',').map((column) => column.trim()).filter(Boolean) });
        }} /></label>
        <label>Series column<Input value={draft.visualization.series || ''} onChange={(event) => visualize({ series: event.target.value })} /></label>
        <label>Position<Input type="number" min="0" max="10000" value={draft.position} onChange={(event) => change({ position: Number(event.target.value) })} /></label>
      </div>
      <div className="admin-controls">
        <Button variant="outline" disabled={busy || !filters} onClick={() => action('run')}>{busy ? 'Working…' : 'Run'}</Button>
        <Button disabled={busy || !draft.title.trim()} onClick={() => action('save')}>Save</Button>
        {draft.id && <>
          <Button variant="outline" disabled={Boolean(busy)} onClick={() => open({ ...draft, id: undefined, title: `${draft.title} copy`, revision: 1 })}>Duplicate</Button>
          <Button variant="destructive" data-agent-confirm="Delete this saved query" disabled={Boolean(busy)} onClick={() => action('delete')}>Delete</Button>
        </>}
      </div>
      {result && <><Chart result={result} config={draft.visualization} />{result.truncated && <p>Results truncated</p>}</>}
    </fieldset>}
    {catalog && <p className="admin-collection">
      {catalog.collection_started_at ? `Collection since ${new Date(catalog.collection_started_at).toISOString().slice(0, 10)} UTC` : 'No events collected yet'}
    </p>}
    <div className="admin-definitions">
      <details className="admin-disclosure">
        <summary>Metric definitions</summary>
        <p>Active users: distinct verified accounts with activity. Visits: browser sessions, expiring after 30 minutes without reports. Logged-in and logged-out visits overlap when someone signs in. Daily uniques cannot be added to produce range totals. Tracking begins with this release; earlier history is excluded. Today is partial.</p>
      </details>
    </div>
    {filters && <div className="admin-grid">
      {queries.map((query) => <QueryCard key={query.id} query={query} filters={filters} onEdit={open} refresh={refresh} onAccessLost={onAccessLost} />)}
    </div>}
    {!loading && !loadError && !queries.length && <p>No saved queries</p>}
  </section>;
}
