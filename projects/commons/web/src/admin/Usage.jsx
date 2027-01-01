import React, { useEffect, useRef, useState } from 'react';
import { SegmentedControl, SegmentedControlItem, Button } from '@/components/ui';
import { adminRequest } from './api.js';
import { Loading, RequestError } from './AdminControls.jsx';
import CloudflareUsage from './CloudflareUsage.jsx';
import DailyBars from './DailyBars.jsx';

const DAY = 86400000;
const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days']];
const NAMES = { commons: 'Cozy Commons', arcade: 'Arcade', dice: 'Dice', trips: 'Trips', crowdset: 'Crowdset', fantasy: 'Fantasy', chefs: 'Chefs' };
const IN_RANGE = 'created_at >= $1::timestamptz AND created_at < $2::timestamptz';
const AGENT_VISITS = `SELECT session_id FROM analytics.events WHERE ${IN_RANGE} AND actor = 'agent' AND session_id IS NOT NULL`;
const BY_PEOPLE = `actor = 'person' AND coalesce(session_id, '') NOT IN (${AGENT_VISITS})`;
const COUNTS = `count(DISTINCT user_id) FILTER (WHERE identity_status = 'verified') AS people, count(DISTINCT session_id) AS visits`;
export const QUERIES = {
  apps: `SELECT project, ${COUNTS} FROM analytics.events WHERE ${IN_RANGE} AND ${BY_PEOPLE} GROUP BY project
UNION ALL SELECT 'all' AS project, ${COUNTS} FROM analytics.events WHERE ${IN_RANGE} AND ${BY_PEOPLE}
UNION ALL SELECT 'agents' AS project, 0 AS people, count(DISTINCT session_id) AS visits FROM analytics.events WHERE ${IN_RANGE} AND session_id IN (${AGENT_VISITS})
ORDER BY visits DESC, project`,
  days: `WITH days AS (SELECT generate_series($1::timestamptz, $2::timestamptz - '1 day'::interval, '1 day'::interval) AS day)
SELECT days.day::date AS day, count(DISTINCT events.session_id) AS visits
FROM days LEFT JOIN analytics.events events ON events.created_at >= days.day AND events.created_at < days.day + '1 day'::interval
AND events.${BY_PEOPLE}
GROUP BY days.day ORDER BY days.day`,
  people: `SELECT user_id::text AS id, coalesce(display_name, 'No name') AS name, count(DISTINCT day) AS days, max(last_called_at) AS last_at
FROM analytics.route_users WHERE day >= $1::timestamptz::date AND day::timestamptz < $2::timestamptz AND actor = 'person'
GROUP BY user_id, display_name ORDER BY last_at DESC`,
  agents: `SELECT user_id::text AS id, surface, coalesce(display_name, 'No name') AS name, sum(calls) AS calls, max(last_called_at) AS last_at
FROM analytics.route_users WHERE day >= $1::timestamptz::date AND day::timestamptz < $2::timestamptz AND actor = 'agent'
GROUP BY user_id, surface, display_name ORDER BY last_at DESC`,
  errors: `SELECT route, sum(calls) AS errors, max(last_called_at) AS last_at
FROM analytics.route_usage WHERE status_class = 5 AND day >= $1::timestamptz::date AND day::timestamptz < $2::timestamptz
GROUP BY route ORDER BY errors DESC, route`,
  pages: `SELECT project, event_name, path, metadata, count(*) AS times, max(created_at) AS last_at
FROM analytics.events WHERE ${IN_RANGE} AND ${BY_PEOPLE} AND (event_name LIKE '%.page_loaded' OR event_name LIKE '%.page_error')
GROUP BY project, event_name, path, metadata ORDER BY last_at DESC`,
};
const plural = (count, one, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

/** The middle load of each app, in ms. Half of its loads were faster. */
function usualLoads(rows) {
  const loads = {};
  for (const { project, metadata, times } of rows) (loads[project] ||= []).push(...Array(times).fill(metadata.load_ms));
  return Object.fromEntries(Object.entries(loads).map(([project, all]) => [project, all.sort((a, b) => a - b)[Math.floor(all.length / 2)]]));
}

function ago(value) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(value)) / 60000));
  if (minutes < 2) return 'just now';
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (minutes < 60) return format.format(-minutes, 'minute');
  if (minutes < 60 * 24) return format.format(-Math.round(minutes / 60), 'hour');
  return format.format(-Math.round(minutes / 60 / 24), 'day');
}

function useReport(name, range, onAccessLost) {
  const [state, setState] = useState({});
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState((previous) => ({ rows: previous.rows, busy: true }));
    adminRequest('/query', { method: 'POST', body: { ...range, project: null, sql: QUERIES[name] }, signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setState({ rows: result.rows }); })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err.status === 401 || err.status === 403) onAccessLost(err.status);
        else setState({ error: err.message });
      });
    return () => controller.abort();
  }, [name, range, tries, onAccessLost]);
  return { ...state, retry: () => setTries((n) => n + 1) };
}

function Report({ title, titled = true, report, children }) {
  return <section className="admin-panel admin-report" aria-label={title} aria-busy={Boolean(report.busy)}>
    {titled && <h2>{title}</h2>}
    {report.error ? <RequestError error={report.error} onRetry={report.retry} />
      : report.rows ? children(report.rows) : <Loading label="Loading" />}
  </section>;
}

function ShortList({ rows, children }) {
  const [all, setAll] = useState(false);
  return <>
    <ul className="admin-list">{(all ? rows : rows.slice(0, 6)).map(children)}</ul>
    {rows.length > 6 && !all && <Button variant="ghost" onClick={() => setAll(true)}>Show all {rows.length}</Button>}
  </>;
}

function lastDays(days) {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  return { start_at: new Date(+end - (days - 1) * DAY).toISOString(), end_at: new Date(+end + DAY).toISOString() };
}

export default function Usage({ onAccessLost, more }) {
  const [days, setDays] = useState(30);
  const [range, setRange] = useState(() => lastDays(30));
  const lost = useRef(onAccessLost);
  lost.current = onAccessLost;
  const [reportLost] = useState(() => (status) => lost.current(status));
  const apps = useReport('apps', range, reportLost);
  const visits = useReport('days', range, reportLost);
  const people = useReport('people', range, reportLost);
  const agents = useReport('agents', range, reportLost);
  const errors = useReport('errors', range, reportLost);
  const pages = useReport('pages', range, reportLost);
  const loads = usualLoads(pages.rows?.filter((row) => Number.isFinite(row.metadata?.load_ms)) || []);
  const problems = pages.rows?.filter((row) => typeof row.metadata?.error === 'string') || [];
  const total = apps.rows?.find((row) => row.project === 'all');
  const agentVisits = apps.rows?.find((row) => row.project === 'agents')?.visits || 0;
  const byApp = apps.rows?.filter((row) => row.project !== 'all' && row.project !== 'agents') || [];
  const most = Math.max(1, ...byApp.map((row) => row.visits));

  return <section className="admin-usage" aria-label="Usage">
    <SegmentedControl className="admin-range" aria-label="Time range" value={String(days)} onValueChange={(value) => {
      setDays(Number(value));
      setRange(lastDays(Number(value)));
    }}>{RANGES.map(([value, label]) => <SegmentedControlItem key={value} value={String(value)}>{label}</SegmentedControlItem>)}</SegmentedControl>

    <Report title="Overview" titled={false} report={apps}>{() => <>
      <dl className="admin-figures">
        <div><dt>Visits</dt><dd>{(total?.visits || 0).toLocaleString()}</dd></div>
        <div><dt>People</dt><dd>{(total?.people || 0).toLocaleString()}</dd></div>
        <div><dt>Agent visits</dt><dd>{agentVisits.toLocaleString()}</dd></div>
      </dl>
      {visits.error ? <RequestError error={visits.error} onRetry={visits.retry} /> : visits.rows && <DailyBars rows={visits.rows} />}
    </>}</Report>

    <Report title="Apps" report={apps}>{() => byApp.length === 0 ? <p className="admin-muted">No visits yet.</p>
      : <ul className="admin-list">{byApp.map((row) => <li key={row.project} className="admin-app-bar">
        <strong>{NAMES[row.project] || row.project}</strong>
        <span className="admin-muted">{plural(row.visits, 'visit')}{row.people > 0 && ` · ${plural(row.people, 'person', 'people')}`}{loads[row.project] !== undefined && ` · opens in ${(loads[row.project] / 1000).toFixed(1)} s`}</span>
        <i style={{ width: `${row.visits / most * 100}%` }} aria-hidden="true" />
      </li>)}</ul>}</Report>

    <CloudflareUsage onAccessLost={reportLost} />

    <Report title="People" report={people}>{(rows) => rows.length === 0 ? <p className="admin-muted">No people yet.</p>
      : <ShortList rows={rows}>{(row) => <li key={row.id} className="admin-line">
        <strong>{row.name}</strong><span className="admin-muted">{plural(row.days, 'day')} · {ago(row.last_at)}</span>
      </li>}</ShortList>}</Report>

    {(agents.error || agents.rows?.length > 0) && <Report title="Agents" report={agents}>{(rows) => <ShortList rows={rows}>{(row) => <li key={row.id + row.surface} className="admin-line">
        <strong>{row.surface === 'mcp' ? `${row.name}’s agent` : row.name}</strong><span className="admin-muted">{plural(row.calls, 'call')} · {ago(row.last_at)}</span>
      </li>}</ShortList>}</Report>}

    {(pages.error || problems.length > 0) && <Report title="Page problems" report={pages}>{() => <ShortList rows={problems}>{(row) => <li key={`${row.project}${row.path}${JSON.stringify(row.metadata)}`} className="admin-line">
        <code>{row.metadata.error}</code>
        <span className="admin-muted">{NAMES[row.project] || row.project} {row.path} · {plural(row.times, 'time')} · {ago(row.last_at)}</span>
        {row.metadata.where && <span className="admin-muted admin-where">{row.metadata.where}</span>}
      </li>}</ShortList>}</Report>}

    {(errors.error || errors.rows?.length > 0) && <Report title="Errors" report={errors}>{(rows) => <ShortList rows={rows}>{(row) => <li key={row.route} className="admin-line">
        <code>{row.route}</code><span className="admin-muted">{row.errors.toLocaleString()} · {ago(row.last_at)}</span>
      </li>}</ShortList>}</Report>}
    {more}
  </section>;
}
