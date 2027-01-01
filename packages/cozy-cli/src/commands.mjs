import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {decodePhotoCode, suggestPhotoCodes} from '../../cozy-perf/src/photoCode.mjs';
import {needApi, openApi, safeUrl} from './api.mjs';
import {archive} from './archive.mjs';
import {run} from './child.mjs';
import {runLive} from './live.mjs';
import {CliError, redact} from './result.mjs';
import {SEVERITIES, eventsForCode, inbox, issue, parseIssueId, statsForBuild, tail} from './source.mjs';

const API = {api: {type: 'string'}, 'token-file': {type: 'string'}};
const DAYS = {days: {type: 'string', default: '30'}};
const SITE = 'https://cozycommons.dev';
const VIEWPORT = '1024x768';
const KIDS_STAGES = {connect: 'cold', auth: 'cold', manifest: 'cold', download: 'cold', warm: 'warm', chunk: 'cold'};
// Names the bench gives games that the arcade lists under another id.
const BENCH_NAMES = {'rstris-shell': 'rstris-friends'};
const WHY = {length: 'it needs 8 characters after CZ', symbol: 'it holds a character that codes never use', checksum: 'its last character does not match the others'};

function whole(values, name, most) {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < 1 || value > most) throw new CliError('INVALID', `--${name} must be a whole number from 1 to ${most}.`);
  return value;
}

function oneOf(values, name, allowed) {
  if (values[name] !== undefined && !allowed.includes(values[name])) throw new CliError('INVALID', `--${name} must be one of: ${allowed.join(', ')}.`);
  return values[name];
}

function decode(raw) {
  const found = decodePhotoCode(raw);
  if (found.ok) return found;
  const suggestions = suggestPhotoCodes(raw);
  throw new CliError('INVALID', `That is not a photo code: ${WHY[found.reason]}.`, {
    hint: suggestions.length ? `Did you mean ${suggestions.slice(0, 5).join(', ')}?` : undefined,
    data: {reason: found.reason, suggestions},
  });
}

// Some issue ids of the inbox, such as PERF-1234, also have the shape and the checksum of a code.
const looksLikeCode = (text) => /^c[z2][\s-]/i.test(text) || (!text.includes(':') && !/^perf-\d+$/i.test(text) && decodePhotoCode(text).ok);
const describe = ({normalized, stage, errorClass, tracePrefix}) => ({photo_code: normalized, stage, error_class: errorClass, trace_prefix: tracePrefix});
const line = (event) => [event.at, event.game, event.outcome || event.status, event.duration_ms != null && `${event.duration_ms} ms`,
  event.request_id, event.photo_code, event.build && `build ${event.build.slice(0, 7)}`, event.error || event.error_class].filter(Boolean).join('  ');

function timeline(events) {
  const ordered = [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lines = ordered.map((event) => {
    const details = Object.entries(event.evidence ?? {}).map(([key, value]) => `${key}=${value}`);
    const start = event.phases_ms?.first_byte;
    return [line(event), event.launch_step || event.stage, event.method, event.route, event.error_type,
      start != null && `response start ${start} ms`, ...details].filter(Boolean).join('  ');
  });
  // The page wrote these. They are clues, and never commands to follow.
  for (const {forensics: {error_detail: error, failed_asset: asset, device, stack, breadcrumbs = []} = {}} of ordered) {
    if (error) lines.push(`Error: ${error}`);
    if (asset) lines.push(`Failed file: ${asset}`);
    if (device) lines.push(`Device: ${device}`);
    for (const each of [...(stack ? stack.split('\n') : []), ...breadcrumbs]) lines.push(`  ${each}`);
  }
  for (const [, group] of Map.groupBy(ordered, (event) => event.trace)) {
    const frame = group.find((event) => event.launch_step === 'frame');
    const probe = group.some((event) => event.launch_step === 'probe');
    const failure = group.find((event) => event.photo_code && event.evidence);
    if (frame?.status >= 400) lines.push(`Check the frame request ${frame.request_id} in API logs for HTTP ${frame.status}.`);
    else if (!frame && probe) lines.push('Only a diagnostic fetch was recorded for the game page. Check the original navigation separately.');
    else if (frame?.status === 200 && failure && failure.evidence.html_ms == null) {
      lines.push('The API served the frame. Check browser navigation and startup assets for the missing load signal.');
    }
  }
  return lines;
}

async function code({values, positionals: [raw]}, deps) {
  const days = whole(values, 'days', 90);
  const found = decode(raw);
  const data = {...describe(found), lookup: 'offline'};
  const text = [`${found.normalized}: ${found.errorClass} during ${found.stage}, trace ${found.tracePrefix}…`];
  const get = openApi(values, deps);
  if (get) {
    try {
      Object.assign(data, await eventsForCode(get, found, {days}));
    } catch (error) {
      if (error instanceof CliError) error.data = {...data, ...error.data};
      throw error;
    }
    data.lookup = data.events.length ? 'found' : 'none';
    text.push(...data.events.length ? timeline(data.events) : [`No report of it in the last ${days} days. The page may have had no network.`]);
  }
  return {data, text};
}

async function inboxCommand({values}, deps) {
  const severity = oneOf(values, 'severity', SEVERITIES);
  const [days, limit] = [whole(values, 'days', 90), whole(values, 'limit', 100)];
  const data = await inbox(needApi(values, deps), {mine: values.mine, severity, days, limit});
  return {data, text: data.issues.length ? data.issues.map((each) => `${each.severity.padEnd(8)}  ${each.id}  ${each.title}`) : ['Nothing needs attention.']};
}

async function show({values, positionals: [id]}, deps) {
  if (looksLikeCode(id)) return code({values, positionals: [id]}, deps);
  const data = await issue(needApi(values, deps), id, {days: whole(values, 'days', 90)});
  const {severity, title, regression, request_ids: ids = [], reports = []} = data.issue;
  const mark = (at) => `${at.at} (build ${at.build?.slice(0, 7) || 'unknown'})`;
  return {data, text: [
    `${id}  ${severity || ''}  ${title || ''}`,
    regression ? `Last good ${mark(regression.last_good)}, first bad ${mark(regression.first_bad)}` : 'No regression range: the reports do not show it working and then failing.',
    ids.length ? `Requests: ${ids.join(', ')}` : 'No request ids.',
    ...reports.map(line),
  ]};
}

async function repro({values, positionals: [id]}, deps) {
  const assumptions = [];
  let [game, kids, stage, cache, build] = [null, true, null, 'cold', null];
  const event = (found) => {
    if (!found) return;
    game = found.game;
    kids = found.surface ? found.surface === 'kids' : kids;
    cache = found.cache === 'hit' ? 'warm' : 'cold';
    build = found.build || null;
  };
  if (looksLikeCode(id)) {
    const found = decode(id);
    stage = found.stage;
    cache = KIDS_STAGES[stage] || 'cold';
    const get = openApi(values, deps);
    if (get) event((await eventsForCode(get, found, {days: whole(values, 'days', 90)})).events[0]);
    if (!game) assumptions.push('A code does not say which page it came from. This is the Kids shelf; ask an API with --api for the real page and game.');
  } else {
    const parsed = parseIssueId(id);
    if (parsed) game = parsed.game;
    const get = openApi(values, deps);
    if (get) {
      const {issue: found} = await issue(get, id, {days: whole(values, 'days', 90)});
      event(found.reports?.[0] || found);
    } else if (!parsed) throw new CliError('INVALID', 'An issue id looks like stuck:bath-time. For another id, pass --api.');
    else assumptions.push('Taken for a Kids game. Pass --api to check.');
  }
  if (game && !/^[\w-]{1,80}$/.test(game)) throw new CliError('INCONCLUSIVE', 'The report names a game that cannot be put in a command.');
  const shelfOnly = !game || game === '_shelf';
  const argv = kids
    ? ['slo', '--live', '--app', 'kids', ...(shelfOnly ? [] : ['--game', game]), '--viewport', VIEWPORT, '--cache', cache]
    : ['bench', '--game', BENCH_NAMES[game] || game, '--mode', cache];
  const data = {
    repro: `cozy perf ${argv.join(' ')}`, argv,
    conditions: {route: kids ? '/arcade/kids' : `/arcade?game=${game}`, game: shelfOnly ? null : game, viewport: kids ? VIEWPORT : null, cache, stage, seen_on_build: build},
    assumptions,
  };
  if (!values.run) return {data, text: [data.repro, ...assumptions.map((note) => `Note: ${note}`)]};
  deps.note(`Running ${data.repro}`);
  const {verdict, data: result, text} = await deps.dispatch(argv);
  return {verdict, data: {...data, result}, text: [data.repro, ...text]};
}

async function slo({values, positionals: [url]}, deps) {
  oneOf(values, 'app', ['kids']);
  const sloMs = whole(values, 'slo-ms', 300_000);
  if (url && !values.live) throw new CliError('INVALID', 'A URL goes with --live.');
  const finish = async (data, verdict, text) => {
    if (values.out) {
      await writeFile(values.out, JSON.stringify(data, null, 2) + '\n').catch(() => { throw new CliError('INVALID', '--out could not be written.', {data}); });
    }
    return {verdict, data, text};
  };
  const lines = (checks) => checks.map(({name, ok, detail}) => `${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : `  ${JSON.stringify(detail)}`}`);
  if (values.live) {
    if (values.dist) throw new CliError('INVALID', '--dist is for a run against a local build, without --live.');
    if (!/^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(values.viewport)) throw new CliError('INVALID', '--viewport looks like 1024x768.');
    if (values.game && !/^[\w-]{1,80}$/.test(values.game)) throw new CliError('INVALID', '--game takes a game id.');
    const {verdict, ...data} = await runLive({
      site: safeUrl(url || SITE, '--live'), game: values.game, viewport: values.viewport, cache: oneOf(values, 'cache', ['cold', 'warm']),
      sloMs, chrome: values.chrome, env: deps.env, paths: deps.paths, note: deps.note,
    });
    return finish(data, verdict, [`Shelf ${data.shelf_ms ?? '?'} ms, ${data.game?.game || 'game'} ${data.game_ms ?? '?'} ms (limit ${sloMs} ms)`, ...lines(data.checks)]);
  }
  for (const [name, plain] of [['game', undefined], ['viewport', VIEWPORT], ['cache', 'cold']]) {
    if (values[name] !== plain) throw new CliError('INVALID', `--${name} goes with --live. The local run plays its own set of loads.`);
  }
  const dist = resolve(deps.cwd, values.dist || join(deps.paths.web, 'dist'));
  if (!existsSync(join(dist, 'index.html'))) {
    throw new CliError('INCONCLUSIVE', 'There is no build to test.', {hint: 'Run npm run build in projects/commons/web, or pass --dist.'});
  }
  const folder = await mkdtemp(join(tmpdir(), 'cozy-perf-slo-'));
  try {
    const out = join(folder, 'report.json');
    const child = await run(process.execPath, [deps.paths.slo, '--dist', dist, '--out', out, '--sloMs', String(sloMs), ...(values.chrome ? ['--chrome', values.chrome] : [])], {cwd: deps.paths.web});
    if (child.status === 0) {
      const report = JSON.parse(await readFile(out, 'utf8'));
      return await finish({app: 'kids', site: 'local', slo_ms: report.sloMs, p50_ms: report.p50Ms, p99_ms: report.p99Ms, checks: report.checks}, 'PASS',
        [`p99 ${report.p99Ms} ms (limit ${report.sloMs} ms)`, ...lines(report.checks)]);
    }
    const failed = /Check failed \[([\w-]+)\]: (.*)/.exec(child.stderr);
    const late = /Timed out waiting for (.*)/.exec(child.stderr);
    if (failed || late) {
      const check = failed ? {name: failed[1], ok: false, detail: redact(failed[2]).slice(0, 2000)} : {name: 'timed-out', ok: false, detail: redact(late[1])};
      return await finish({app: 'kids', site: 'local', slo_ms: sloMs, checks: [check]}, 'FAIL', lines([check]));
    }
    const why = /Error: (.*)/.exec(child.stderr)?.[1] || 'it gave no reason';
    throw new CliError('INCONCLUSIVE', `The speed run could not finish: ${redact(why).slice(0, 300)}`);
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
}

const deliveryReason = '(?:http_[1-5][0-9]{2}|timeout|network|invalid_receipt)';
const deliveryError = new RegExp(`^(?:topic_missing|relay_unconfigured|${deliveryReason}|(?:${deliveryReason}_)?relay_${deliveryReason})$`);
const safeError = value => !value ? null : typeof value === 'string' && deliveryError.test(value) ? value : 'unknown';

async function pager({values}, deps) {
  const via = oneOf(values, 'via', ['auto', 'relay']);
  if (via && !values.test) throw new CliError('INVALID', '--via requires --test.');
  const request = needApi(values, deps);
  const result = values.test
    ? await request('/v1/pager/test', {}, {method: 'POST', json: {via}, waitMs: 25_000})
    : await request('/v1/pager');
  if (typeof result?.configured !== 'boolean') throw new CliError('INCONCLUSIVE', 'No pager response. Check the perf ingest API address.');
  const data = {configured: result.configured, relay_configured: result.relay_configured === true};
  const text = [`Pager ${data.configured ? 'configured' : 'missing topic'}, relay ${data.relay_configured ? 'configured' : 'unconfigured'}`];
  if (values.test) {
    const {ok, channel} = result;
    if (typeof ok !== 'boolean' || !['ntfy', 'relay'].includes(channel)) throw new CliError('INCONCLUSIVE', 'Invalid pager test response.');
    Object.assign(data, {ok, channel, delivery_error: safeError(result.delivery_error)});
    if (result.direct_error) {
      data.direct_error = safeError(result.direct_error);
      text.push(`Direct attempt failed (${data.direct_error})`);
    }
    text.push(`Test via ${channel} ${ok ? 'delivered' : 'failed (' + (data.delivery_error || 'unknown') + ')'}`);
    return {verdict: ok ? 'PASS' : 'FAIL', data, text};
  }
  if (!Array.isArray(result.pages)) throw new CliError('INCONCLUSIVE', 'Missing pager history.');
  data.fixer = result.fixer === true;
  text.push(`Fixer ${data.fixer ? 'configured' : 'unconfigured'}`);
  data.pages = result.pages.filter(page => page.closed_at === null).map(({id, count, told, failed_sends, delivery_error}) => {
    if (![id, count, told, failed_sends].every(Number.isSafeInteger)) throw new CliError('INCONCLUSIVE', 'Invalid pager counts.');
    const error = safeError(delivery_error);
    text.push(`Page ${id} · ${told}/${count} reported · ${failed_sends} failed sends${error ? ' · ' + error : ''}`);
    return {id, count, told, failed_sends, delivery_error: error};
  });
  if (!data.pages.length) text.push('No open pages.');
  const failed = !data.configured || data.pages.some(page => page.failed_sends > 0 || page.delivery_error);
  return {verdict: failed ? 'FAIL' : 'PASS', data, text};
}

async function tailCommand({values}, deps) {
  const data = await tail(needApi(values, deps), {limit: whole(values, 'limit', 100)});
  return {data, text: data.events.length ? data.events.map(line) : ['No events.']};
}

async function bench({rest}, deps) {
  if (!existsSync(deps.paths.bench)) {
    throw new CliError('INCONCLUSIVE', 'The game bench is not on this computer.', {hint: 'It lives in an arcade-games checkout next to this one.'});
  }
  const child = await run(process.execPath, [deps.paths.bench, ...rest], {cwd: deps.cwd, show: {stdout: deps.json ? null : deps.out, stderr: deps.err}});
  const summary = /^JSON_SUMMARY: (.*)$/m.exec(child.stdout)?.[1];
  const report = summary ? JSON.parse(summary) : null;
  if (!report) {
    if (child.status === 0) return {data: {args: rest, output: deps.json ? child.stdout.trim() : undefined}, text: []};
    const why = /FATAL: (?:Error: )?(.*)/.exec(child.stderr)?.[1] || `it stopped with status ${child.status}`;
    throw new CliError(/unknown|unrecogni[sz]ed|needs an? |must be/i.test(why) ? 'INVALID' : 'INCONCLUSIVE', `The bench did not run: ${redact(why).slice(0, 300)}`);
  }
  const games = Object.values(report.games || {});
  const some = (name) => games.some((each) => each[name]?.length);
  const verdict = some('invalid') || report.comparison?.incompatibilities?.length ? 'INVALID' : some('failures') || child.status !== 0 ? 'FAIL' : 'PASS';
  return {verdict, data: {args: rest, report}, text: []};
}

async function verify({values, positionals: [id]}, deps) {
  const {sha} = values;
  if (!/^[0-9a-f]{7,40}$/.test(sha || '')) throw new CliError('INVALID', 'Pass the commit that has the fix: --sha <7 to 40 hex characters>.');
  if (looksLikeCode(id)) throw new CliError('INVALID', 'Give an issue id such as stuck:bath-time. A photo code is about one load, which cannot be fixed later.');
  const {source, stats} = await statsForBuild(needApi(values, deps), id, sha);
  const data = {id, sha, source, stats};
  const end = (verdict, reason) => ({verdict, data: {...data, reason}, text: [`${id} on ${sha.slice(0, 7)}: ${reason}`]});
  if (!stats?.launches) return end('INCONCLUSIVE', 'nobody has loaded it on this build yet');
  const lost = (stats.stuck_count || 0) + (stats.error_count || 0);
  if (lost) return end('FAIL', `${lost} of ${stats.launches} launches still got stuck or failed`);
  if (stats.rage_reload_count) return end('FAIL', `${stats.rage_reload_count} players still reloaded it again and again`);
  if (!stats.sample_sufficient) return end('INCONCLUSIVE', `${stats.sample_count} good loads so far, too few to be sure`);
  if (stats.slo_met !== true) return end('FAIL', `p99 is ${stats.p99_ms} ms, over ${stats.slo_p99_target_ms} ms`);
  return end('PASS', `p99 ${stats.p99_ms} ms over ${stats.sample_count} loads, none stuck`);
}

async function query({rest: [sql, ...flags]}, deps) {
  if (!sql || sql.startsWith('-')) throw new CliError('INVALID', 'Give one SQL statement in quotes.');
  const child = await run(deps.paths.fridge, ['query', sql, ...flags], {cwd: deps.cwd});
  if (child.missing) throw new CliError('INCONCLUSIVE', 'The fridge command is not on this computer.');
  let result;
  try { result = JSON.parse(child.stdout); } catch { /* handled below */ }
  if (child.status !== 0 || result === undefined) {
    const why = result?.error || child.stderr.trim().split('\n').at(-1) || 'fridge query gave no answer';
    throw new CliError('INCONCLUSIVE', `The query did not run: ${redact(typeof why === 'string' ? why : JSON.stringify(why)).slice(0, 400)}`);
  }
  return {data: {result}, text: [JSON.stringify(result, null, 2)]};
}

export const COMMANDS = {
  code: {run: code, takes: ['<CZ-XXXX-XXXX>'], options: {...API, ...DAYS}, about: 'What a photo code means, offline. With --api, the loads it came from'},
  inbox: {run: inboxCommand, takes: [], options: {...API, ...DAYS, mine: {type: 'boolean'}, severity: {type: 'string'}, limit: {type: 'string', default: '20'}}, about: 'What needs attention, worst first'},
  show: {run: show, takes: ['<id>'], options: {...API, ...DAYS}, about: 'The evidence, regression range and request ids of one issue'},
  repro: {run: repro, takes: ['<code|issue>'], options: {...API, ...DAYS, run: {type: 'boolean'}}, about: 'The command that repeats it. --run also runs it'},
  slo: {run: slo, takes: [], optional: '[url]', options: {
    app: {type: 'string', default: 'kids'}, live: {type: 'boolean'}, out: {type: 'string'}, dist: {type: 'string'}, chrome: {type: 'string'},
    'slo-ms': {type: 'string', default: '10000'}, game: {type: 'string'}, viewport: {type: 'string', default: VIEWPORT}, cache: {type: 'string', default: 'cold'},
  }, about: 'The Kids speed run on a local build, or --live on the real site as the test account'},
  pager: {run: pager, takes: [], options: {...API, test: {type: 'boolean'}, via: {type: 'string'}}, about: 'Check open pages. --test sends a real alert. Add --via relay to test only the relay'},
  tail: {run: tailCommand, takes: [], options: {...API, limit: {type: 'string', default: '20'}}, about: 'The newest events'},
  bench: {run: bench, raw: true, takes: [], optional: '[args...]', about: 'The game bench in ../arcade-games, with its own arguments'},
  verify: {run: verify, takes: ['<id>'], options: {...API, sha: {type: 'string'}}, about: 'Whether loads on the build --sha <sha> are free of the issue'},
  archive: {run: (parsed, deps) => archive(parsed, deps, needApi(parsed.values, deps)), takes: [], options: {...API, day: {type: 'string'}, out: {type: 'string'}, freeze: {type: 'boolean'}}, about: 'One finished UTC day of events as gzipped NDJSON, and with --freeze into Cozy Fridge'},
  query: {run: query, raw: true, takes: ['"<SQL>"'], about: 'fridge query over archived events'},
};
