// One set of questions for two servers: the perf inbox (/v1), and until that is live the load reports that the
// Commons API keeps (/arcade/telemetry/load).
import {CliError} from './result.mjs';

export const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const KINDS = ['stuck', 'slow', 'reload'];
const BAD = {
  stuck: ({outcome}) => ['stuck', 'unsure', 'session_error', 'session_timeout', 'shelf_error'].includes(outcome),
  slow: ({duration_ms: ms}, target) => ms > target,
  reload: ({reloads, outcome}) => reloads > 0 || outcome === 'reloaded',
};
const TARGET_MS = 10_000;
const MOST = 100;

export function parseIssueId(id) {
  const [, kind, game] = /^([a-z]+):([\w-]{1,80})$/.exec(id) || [];
  return KINDS.includes(kind) ? {kind, game} : null;
}

async function loads(get, query) {
  const found = await get('/arcade/telemetry/load', query);
  if (!found) throw new CliError('INCONCLUSIVE', 'This server has neither a perf inbox nor load reports.');
  if (!Array.isArray(found.newest) || !found.games) throw new CliError('INCONCLUSIVE', 'The load reports came in a shape this version does not know.');
  // An older server ignores a filter it does not know and answers about everything.
  for (const name of ['trace', 'build', 'game']) {
    if (query[name] && found.filters?.[name] !== query[name]) {
      throw new CliError('INCONCLUSIVE', `This server cannot filter load reports by ${name} yet.`);
    }
  }
  return found;
}

function alertsToIssues({alerts, games}) {
  const issue = (kind, severity, entry, title) => ({
    id: `${kind}:${entry.game}`, kind, game: entry.game, severity, title, evidence: entry,
  });
  return [
    ...alerts.high_stuck_games.map((entry) => {
      const lost = entry.stuck_count + entry.error_count;
      const severity = entry.launches >= 5 && lost / entry.launches >= 0.25 ? 'critical' : 'high';
      return issue('stuck', severity, entry, `${lost} of ${entry.launches} launches got stuck or failed`);
    }),
    ...alerts.slo_breached_games.map((entry) => issue('slow', entry.low_sample_warning ? 'low' : 'medium', entry,
      `p99 ${entry.p99_ms} ms over ${entry.sample_count} loads${entry.low_sample_warning ? ', too few to judge' : ''}`)),
    ...alerts.high_reload_games.map((entry) => issue('reload', entry.rage_reload_count ? 'medium' : 'low', entry,
      `${entry.reload_count} of ${games[entry.game]?.launches ?? entry.launches} launches were reloaded`)),
  ];
}

const atLeast = (wanted) => ({severity}) => !wanted || SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(wanted);
const worstFirst = (a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity);

export async function inbox(get, {mine, severity, days, limit}) {
  const own = await get('/v1/inbox', {mine: mine ? 1 : undefined, severity, days, limit});
  if (own) return {source: 'perf-inbox', issues: (own.issues || []).filter(atLeast(severity)).slice(0, limit)};
  if (mine) throw new CliError('INCONCLUSIVE', 'The Commons API does not know who owns an issue. Leave out --mine.');
  const found = await loads(get, {days});
  return {source: 'commons-load-reports', issues: alertsToIssues(found).filter(atLeast(severity)).sort(worstFirst).slice(0, limit)};
}

// Between the last good load and the first bad one that came after it. Null when the reports do not show both.
export function regressionRange(lines, isBad) {
  const inOrder = [...lines].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const first = inOrder.findIndex(isBad);
  const good = inOrder.slice(0, Math.max(0, first)).findLast((line) => line.duration_ms !== null && line.duration_ms !== undefined);
  if (first < 0 || !good) return null;
  const mark = ({at, build = null, package: digest = null}) => ({at, build, package: digest});
  const [from, to] = [mark(good), mark(inOrder[first])];
  return {last_good: from, first_bad: to, changed: ['build', 'package'].filter((part) => from[part] && to[part] && from[part] !== to[part])};
}

export async function issue(get, id, {days}) {
  const own = await get(`/v1/issues/${encodeURIComponent(id)}`);
  if (own) return {source: 'perf-inbox', issue: own.issue || own};
  const parsed = parseIssueId(id);
  if (!parsed) throw new CliError('INCONCLUSIVE', `No issue ${id} on this server.`);
  const found = await loads(get, {game: parsed.game, days, limit: MOST});
  const target = found.overall?.slo_p99_target_ms || TARGET_MS;
  const isBad = (line) => BAD[parsed.kind](line, target);
  const bad = found.newest.filter(isBad);
  const summary = alertsToIssues(found).find((entry) => entry.id === id);
  if (!summary && !bad.length) throw new CliError('INCONCLUSIVE', `No sign of ${id} in the last ${days} days.`);
  return {
    source: 'commons-load-reports',
    issue: {
      ...(summary || {id, ...parsed, severity: 'low', title: `${bad.length} past reports, no longer an alert`, evidence: null}),
      stats: found.games[parsed.game] || null,
      reports_read: found.newest.length,
      reports_complete: found.newest.length < MOST,
      regression: regressionRange(found.newest, isBad),
      request_ids: [...new Set(bad.map((line) => line.request_id).filter(Boolean))],
      photo_codes: [...new Set(bad.map((line) => line.photo_code).filter(Boolean))],
      reports: bad.slice(0, 20),
    },
  };
}

export async function eventsForCode(get, {normalized, tracePrefix}, {days}) {
  const own = await get(`/v1/code/${normalized}`);
  if (own) return {source: 'perf-inbox', events: own.events || []};
  const found = await loads(get, {trace: tracePrefix, days, limit: MOST});
  return {source: 'commons-load-reports', events: found.newest.filter(({trace}) => trace?.startsWith(tracePrefix))};
}

export async function tail(get, {limit}) {
  const own = await get('/v1/events', {limit});
  if (own) return {source: 'perf-inbox', events: (own.events || []).slice(0, limit)};
  return {source: 'commons-load-reports', events: (await loads(get, {limit, days: 7})).newest.slice(0, limit)};
}

export async function statsForBuild(get, id, sha) {
  const own = await get(`/v1/issues/${encodeURIComponent(id)}/verify`, {build: sha});
  if (own) return {source: 'perf-inbox', stats: own.stats || null};
  const parsed = parseIssueId(id);
  if (!parsed) throw new CliError('INCONCLUSIVE', `No issue ${id} on this server.`);
  const found = await loads(get, {game: parsed.game, build: sha, days: 30, limit: MOST});
  return {source: 'commons-load-reports', stats: found.games[parsed.game] || null};
}
