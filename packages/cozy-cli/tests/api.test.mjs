import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {regressionRange} from '../src/source.mjs';
import {CODE, TRACE, commons, cozy, cozyJson, folder, report, serve, signedIn, stats} from './helpers.mjs';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const stuck = (extra) => report({outcome: 'stuck', duration_ms: null, photo_code: CODE, build: NEW, at: '2026-12-22T10:00:00Z', ...extra});
const ALERTS = {
  high_stuck_games: [{game: 'bath-time', stuck_count: 2, error_count: 1, aborted_count: 0, launches: 8}],
  slo_breached_games: [{game: 'snack-time', p99_ms: 14_000, launches: 2, sample_count: 2, low_sample_warning: true}],
  high_reload_games: [{game: 'bubble-pop', reload_rate_pct: 20, reload_count: 4, rage_reload_count: 1, launches: 20}],
};

test('a code finds the load it came from, and only that one', async (t) => {
  const api = await commons(t, {newest: [stuck(), report({trace: '4f3a91d000000000'})]});
  const found = await cozyJson(['code', CODE], signedIn(api));
  assert.equal(found.lookup, 'found');
  assert.deepEqual(found.events.map(({trace}) => trace), [TRACE]);
  assert.equal(api.asked.at(-1).query.trace, '4f3a91c');
  const none = await cozyJson(['code', 'CZ-TMY2-1YS3'], signedIn(api));
  assert.deepEqual([none.code, none.lookup, none.events], [0, 'none', []]);
});

test('code orders the frame and the later probe and points at the failed request', async (t) => {
  const api = await serve(t, () => ({json: {events: [
    {at: '2026-12-22T10:00:12Z', trace: TRACE, launch_step: 'probe', status: 200},
    {at: '2026-12-22T10:00:10Z', trace: TRACE, photo_code: CODE, evidence: {prior_paint: false}},
    {at: '2026-12-22T10:00:01Z', trace: TRACE, launch_step: 'frame', status: 404, request_id: 'cz-123', phases_ms: {first_byte: 30}},
  ]}}));
  const {out} = await cozy(['code', CODE], signedIn(api));
  assert.match(out, /frame .*response start 30 ms.*prior_paint=false.*probe.*Check the frame request cz-123 .*404/s);
});

test('code says how the load failed, line by line', async (t) => {
  const forensics = {error_detail: 'TypeError: no', failed_asset: 'engine/love.wasm', device: '390x844 dpr=3', stack: 'at a (b.js:1:2)\nat c (d.js:3:4)', breadcrumbs: ['+0.0s tap:bath-time', '+4.8s res-fail:engine/love.wasm']};
  const api = await serve(t, () => ({json: {events: [{at: '2026-12-22T10:00:10Z', trace: TRACE, photo_code: CODE, forensics}]}}));
  const {out} = await cozy(['code', CODE], signedIn(api));
  assert.match(out, /Error: TypeError: no\nFailed file: engine\/love\.wasm\nDevice: 390x844 dpr=3\n {2}at a \(b\.js:1:2\)\n {2}at c \(d\.js:3:4\)\n {2}\+0\.0s tap:bath-time\n {2}\+4\.8s res-fail/);
  assert.deepEqual((await cozyJson(['code', CODE], signedIn(api))).events[0].forensics, forensics);
});

test('a refused lookup is AUTH_ERROR and still says what the code means', async (t) => {
  const api = await commons(t);
  for (const token of ['', 'someone-else']) {
    const found = await cozyJson(['code', CODE], {env: {COZY_PERF_URL: api.url, COZY_PERF_TOKEN: token}});
    assert.deepEqual([found.code, found.stage, found.error_class], [4, 'download', 'stalled']);
    assert.ok(!JSON.stringify(found).includes('someone-else'));
  }
});

test('the token can come from a file, and never goes to a second server', async (t) => {
  const api = await commons(t, {newest: [report()]});
  const file = join(await folder(t), 'token');
  await writeFile(file, 'admin-token\n');
  assert.equal((await cozyJson(['tail', '--api', api.url, '--token-file', file])).code, 0);
  assert.equal((await cozyJson(['tail', '--api', api.url, '--token-file', `${file}-gone`])).code, 4);
  const away = await serve(t, () => ({status: 302, headers: {Location: `${api.url}/v1/events`}}));
  const before = api.asked.length;
  assert.equal((await cozyJson(['tail'], signedIn(away))).code, 3);
  assert.equal(api.asked.length, before);
});

test('the inbox lists alerts, worst first, and filters by severity', async (t) => {
  const api = await commons(t, {alerts: ALERTS, games: {'bubble-pop': stats({launches: 20})}});
  const {issues, source} = await cozyJson(['inbox'], signedIn(api));
  assert.equal(source, 'commons-load-reports');
  assert.deepEqual(issues.map(({id, severity}) => [id, severity]), [['stuck:bath-time', 'critical'], ['reload:bubble-pop', 'medium'], ['slow:snack-time', 'low']]);
  assert.deepEqual((await cozyJson(['inbox', '--severity', 'high'], signedIn(api))).issues.map(({id}) => id), ['stuck:bath-time']);
  assert.match((await cozy(['inbox'], signedIn(api))).out, /^critical {2}stuck:bath-time/);
  assert.equal((await cozyJson(['inbox', '--mine'], signedIn(api))).code, 3);
});

test('the perf inbox is asked first when the server has one', async (t) => {
  const api = await serve(t, ({url}) => ({
    '/v1/inbox': {json: {issues: [{id: 'iss-1', severity: 'high', title: 'Slow shelf'}, {id: 'iss-2', severity: 'low', title: 'x'}]}},
    '/v1/issues/iss-1': {json: {issue: {id: 'iss-1', severity: 'high', title: 'Slow shelf', game: 'bath-time', request_ids: ['cz-1'], surface: 'kids'}}},
    '/v1/issues/iss-1/verify': {json: {stats: stats()}},
    '/v1/events': {json: {events: [{at: 'now', trace: TRACE, status: 'stuck'}]}},
    [`/v1/code/${CODE}`]: {json: {events: [{at: 'now', trace: TRACE, game: 'snack-time', surface: 'kids'}]}},
  })[url.pathname]);
  const ask = (...args) => cozyJson(args, signedIn(api));
  assert.deepEqual((await ask('inbox', '--mine', '--severity', 'high')).issues.map(({id}) => id), ['iss-1']);
  assert.equal(api.asked[0].query.mine, '1');
  assert.deepEqual((await ask('show', 'iss-1')).issue.request_ids, ['cz-1']);
  assert.equal((await ask('tail')).events.length, 1);
  assert.equal((await ask('verify', 'iss-1', '--sha', NEW)).verdict, 'PASS');
  assert.equal(api.asked.at(-1).query.build, NEW);
  assert.match((await ask('repro', CODE)).repro, /--game snack-time/);
  assert.match((await ask('repro', 'iss-1')).repro, /--game bath-time/);
  assert.ok(api.asked.every(({path}) => path.startsWith('/v1/')));
});

test('an issue shows its evidence, where it began and its request ids', async (t) => {
  const api = await commons(t, {
    alerts: {high_stuck_games: ALERTS.high_stuck_games}, games: {'bath-time': stats({stuck_count: 2})},
    newest: [stuck({request_id: 'cz-late-2', at: '2026-12-23T10:00:00Z'}), stuck(), report({build: OLD, at: '2026-12-21T10:00:00Z'}), report()],
  });
  const {issue} = await cozyJson(['show', 'stuck:bath-time'], signedIn(api));
  assert.deepEqual([issue.severity, issue.stats.stuck_count, issue.reports.length], ['critical', 2, 2]);
  assert.deepEqual(issue.request_ids, ['cz-late-2', `cz-${TRACE}-1`]);
  assert.deepEqual(issue.photo_codes, [CODE]);
  assert.deepEqual(issue.regression, {
    last_good: {at: '2026-12-21T10:00:00Z', build: OLD, package: null}, first_bad: {at: '2026-12-22T10:00:00Z', build: NEW, package: null}, changed: ['build'],
  });
  assert.match((await cozy(['show', 'stuck:bath-time'], signedIn(api))).out, /Last good .* \(build aaaaaaa\), first bad .* \(build bbbbbbb\)/);
  assert.equal((await cozyJson(['show', CODE], signedIn(api))).lookup, 'found');
  assert.equal((await cozyJson(['show', 'slow:sleepy-train'], signedIn(api))).code, 3);
  assert.equal((await cozyJson(['show', 'iss-9'], signedIn(api))).code, 3);
});

test('a regression range needs a good load before the bad one', () => {
  const bad = ({outcome}) => outcome === 'stuck';
  assert.equal(regressionRange([stuck()], bad), null);
  assert.equal(regressionRange([report()], bad), null);
  assert.equal(regressionRange([stuck(), report({at: '2026-12-25T00:00:00Z'})], bad), null);
  assert.deepEqual(regressionRange([stuck({build: OLD}), report()], bad).changed, []);
});

test('tail gives the newest events', async (t) => {
  const api = await commons(t, {newest: Array.from({length: 30}, (_, n) => report({launch_id: `l-${n}`}))});
  assert.equal((await cozyJson(['tail', '--limit', '7'], signedIn(api))).events.length, 7);
  assert.match((await cozy(['tail', '--limit', '1'], signedIn(api))).out, /bath-time {2}painted {2}900 ms/);
});

test('verify passes only with enough good loads on that build', async (t) => {
  const outcome = async (extra, lines = [report({build: NEW})]) => {
    const api = await commons(t, {newest: lines, games: extra && {'bath-time': stats(extra)}});
    const result = await cozyJson(['verify', 'stuck:bath-time', '--sha', NEW.slice(0, 9)], signedIn(api));
    assert.equal(api.asked.at(-1).query.build, NEW.slice(0, 9));
    return result.verdict;
  };
  assert.equal(await outcome({}), 'PASS');
  assert.equal(await outcome({stuck_count: 1, slo_met: false}), 'FAIL');
  assert.equal(await outcome({error_count: 1, sample_sufficient: false, slo_met: false}), 'FAIL');
  assert.equal(await outcome({rage_reload_count: 1, slo_met: false}), 'FAIL');
  assert.equal(await outcome({p99_ms: 12_000, slo_met: false}), 'FAIL');
  assert.equal(await outcome({sample_count: 3, sample_sufficient: false}), 'INCONCLUSIVE');
  assert.equal(await outcome({p99_ms: 12_000, slo_met: false, sample_sufficient: false}), 'INCONCLUSIVE');
  assert.equal(await outcome({launches: 0}), 'INCONCLUSIVE');
  assert.equal(await outcome(undefined), 'INCONCLUSIVE');
});

test('a server that ignores a filter cannot make verify pass', async (t) => {
  const api = await commons(t, {echo: false, games: {'bath-time': stats()}, newest: [report()]});
  const {verdict, error} = await cozyJson(['verify', 'stuck:bath-time', '--sha', NEW], signedIn(api));
  assert.equal(verdict, 'INCONCLUSIVE');
  assert.match(error, /cannot filter/);
});

test('a server that is down, slow to parse or strange is INCONCLUSIVE', async (t) => {
  const answers = [{status: 500}, {status: 429}, {body: '<html>'}, {json: []}, {json: {newest: 3}}];
  for (const reply of answers) {
    const api = await serve(t, ({url}) => (url.pathname.startsWith('/v1/') ? null : reply));
    assert.equal((await cozyJson(['tail'], signedIn(api))).verdict, 'INCONCLUSIVE');
  }
  assert.equal((await cozyJson(['tail', '--api', 'http://127.0.0.1:1'])).verdict, 'INCONCLUSIVE');
  const bare = await serve(t, () => null);
  assert.match((await cozyJson(['tail'], signedIn(bare))).error, /neither/);
});

test('pager reads only open page counts and safe delivery errors', async t => {
  const page = {id: 2, count: 3, told: 1, failed_sends: 1, closed_at: null, launches: [{name: 'private-name'}], delivery_error: 'http_429_relay_http_502'};
  const api = await serve(t, () => ({json: {configured: true, relay_configured: true, fixer: true, pages: [page, {...page, closed_at: 'yesterday'}]}}));
  const status = await cozyJson(['pager'], signedIn(api));
  assert.equal(status.code, 1);
  assert.deepEqual(status.pages, [{id: 2, count: 3, told: 1, failed_sends: 1, delivery_error: 'http_429_relay_http_502'}]);
  assert.equal(status.relay_configured, true);
  assert.equal(api.asked[0].method, 'GET');
  assert.equal(api.asked[0].path, '/v1/pager');
  page.delivery_error = 'private-name';
  assert.equal((await cozyJson(['pager'], signedIn(api))).pages[0].delivery_error, 'unknown');
  page.closed_at = 'now';
  assert.equal((await cozyJson(['pager'], signedIn(api))).code, 0);
});

test('only --test posts a pager probe and a failed probe exits 1', async t => {
  const result = {configured: true, relay_configured: true, channel: 'relay', direct_error: 'http_503', delivery_error: null, ok: true, topic: 'private-topic'};
  const api = await serve(t, () => ({json: result}));
  const deps = signedIn(api);
  assert.equal((await cozyJson(['pager', '--via', 'relay'], deps)).code, 2);
  assert.equal((await cozyJson(['pager', '--test', '--via', 'bad'], deps)).code, 2);
  assert.equal(api.asked.length, 0);
  const probe = await cozyJson(['pager', '--test'], deps);
  assert.equal(probe.code, 0);
  assert.equal(probe.direct_error, 'http_503');
  assert.equal(probe.channel, 'relay');
  assert.doesNotMatch(JSON.stringify(probe), /private|admin-token/);
  assert.deepEqual(api.asked[0], {method: 'POST', path: '/v1/pager/test', auth: 'Bearer admin-token', query: {}, body: '{}'});
  Object.assign(result, {ok: false, direct_error: null, delivery_error: 'relay_http_429'});
  const failure = await cozy(['pager', '--test', '--via', 'relay'], deps);
  assert.equal(failure.code, 1);
  assert.match(failure.out, /relay_http_429/);
  assert.deepEqual(JSON.parse(api.asked[1].body), {via: 'relay'});
});
