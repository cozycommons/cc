import assert from 'node:assert/strict';
import {existsSync, readdirSync} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {gunzipSync} from 'node:zlib';
import {decodePhotoCode} from '../../cozy-perf/src/photoCode.mjs';
import {TRACE, cozy, cozyJson, folder, program, serve} from './helpers.mjs';

const DAY = '2026-12-20';
const KEY = 'read-key-0123456789abcdef0123456789';
const lines = (count) => Array.from({length: count}, (_, n) => `${JSON.stringify({received_at: `${DAY}T00:00:0${n}.000Z`, trace: TRACE, n})}\n`).join('');
const ingest = (t, body, {count = body.split('\n').length - 1, ...reply} = {}) => serve(t, ({url, req}) => {
  if (url.pathname !== '/v1/archive/export') return null;
  if (req.headers.authorization !== `Bearer ${KEY}`) return {status: 401};
  return {body, type: 'application/x-ndjson', headers: count === null ? {} : {'X-Cozy-Perf-Count': String(count)}, ...reply};
});
const signedIn = ({url}, extra) => ({env: {COZY_PERF_URL: url, COZY_PERF_KEY: KEY}, ...extra});
// Writes down how it was called and what the file held at that moment.
const fridge = (t, log, answer = '{"status":"stored"}', status = 0) => program(t, 'fridge', `#!/usr/bin/env node
const {readFileSync, writeFileSync} = require('node:fs');
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, text: require('node:zlib').gunzipSync(readFileSync(args[2])).toString()}));
console.log(${JSON.stringify(answer)});
process.exitCode = ${status};
`);

test('a finished day goes into a private file, whole', async (t) => {
  const [api, dir] = [await ingest(t, lines(3)), await folder(t)];
  const done = await cozyJson(['archive', '--day', DAY, '--out', 'day.ndjson.gz'], signedIn(api, {cwd: dir}));
  assert.deepEqual([done.verdict, done.day, done.rows, done.file, done.frozen], ['PASS', DAY, 3, join(dir, 'day.ndjson.gz'), null]);
  assert.equal(gunzipSync(await readFile(done.file)).toString(), lines(3));
  assert.equal((await stat(done.file)).mode & 0o777, 0o600);
  assert.deepEqual([api.asked.length, api.asked[0].query], [1, {day: DAY}]);
  await cozyJson(['archive', '--day', DAY, '--out', join(dir, 'day.ndjson')], signedIn(api));
  assert.equal(await readFile(join(dir, 'day.ndjson'), 'utf8'), lines(3));
  assert.deepEqual(readdirSync(dir).sort(), ['day.ndjson', 'day.ndjson.gz']);
  assert.match((await cozy(['archive', '--day', DAY, '--out', join(dir, 'x.ndjson')], signedIn(api))).out, /^2026-12-20: 3 events in /);
});

test('--freeze hands it to fridge as one partition, and leaves no copy behind', async (t) => {
  const [api, dir] = [await ingest(t, lines(2)), await folder(t)];
  const log = join(dir, 'log.json');
  const paths = {fridge: await fridge(t, log)};
  const done = await cozyJson(['archive', '--day', DAY, '--freeze'], signedIn(api, {paths, cwd: dir}));
  assert.deepEqual([done.verdict, done.rows, done.file, done.frozen], ['PASS', 2, null, {status: 'stored'}]);
  const {args, text} = JSON.parse(await readFile(log, 'utf8'));
  assert.deepEqual([args.slice(0, 2), args.slice(3, 9), text], [['table', 'put'], ['--table', 'perf_events', '--partition', DAY, '--name', 'events'], lines(2)]);
  assert.match(args[2], new RegExp(`perf-events-${DAY}\\.ndjson\\.gz$`));
  assert.ok(args[2].startsWith(tmpdir()) && !existsSync(args[2]));
  assert.ok(!JSON.stringify(args).includes(KEY));
  assert.deepEqual(readdirSync(dir), ['log.json']);
});

test('a freeze that fails is not a pass, and a file asked for stays', async (t) => {
  const [api, dir] = [await ingest(t, lines(2)), await folder(t)];
  const out = join(dir, 'day.ndjson.gz');
  const paths = {fridge: await fridge(t, join(dir, 'log.json'), '{"error":"name already holds other content"}', 1)};
  const failed = await cozyJson(['archive', '--day', DAY, '--out', out, '--freeze'], signedIn(api, {paths}));
  assert.deepEqual([failed.verdict, failed.rows, failed.file], ['INCONCLUSIVE', 2, out]);
  assert.match(failed.error, /already holds other content/);
  assert.ok(existsSync(out));
  assert.match((await cozyJson(['archive', '--day', DAY, '--freeze'], signedIn(api, {paths: {fridge: '/nowhere/fridge'}}))).error, /not on this computer/);
});

test('a day that was cut off or mixed up is never written or frozen', async (t) => {
  const dir = await folder(t);
  const log = join(dir, 'log.json');
  const paths = {fridge: await fridge(t, log)};
  const whole = lines(3);
  for (const [body, count] of [[lines(2), 3], [whole, 2], [whole.slice(0, -1), 3], [whole.slice(0, -9), 3], ['', 1], [whole, null], [whole, 'three'], ['<html>\n', 1], ['null\n', 1]]) {
    const api = await ingest(t, body, {count});
    const done = await cozyJson(['archive', '--day', DAY, '--out', join(dir, 'day.ndjson.gz'), '--freeze'], signedIn(api, {paths}));
    assert.deepEqual([body, done.verdict], [body, 'INCONCLUSIVE']);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('a quiet day passes and freezes nothing', async (t) => {
  const [api, dir] = [await ingest(t, '', {count: 0}), await folder(t)];
  const done = await cozyJson(['archive', '--day', DAY, '--freeze'], signedIn(api, {paths: {fridge: await fridge(t, join(dir, 'log.json'))}}));
  assert.deepEqual([done.verdict, done.rows, done.frozen, readdirSync(dir)], ['PASS', 0, null, []]);
});

test('wrong use is caught before the server is asked', async (t) => {
  const api = await ingest(t, lines(1));
  const today = new Date().toISOString().slice(0, 10);
  for (const args of [[], ['--day', DAY], ['--day', '2026-02-30', '--freeze'], ['--day', 'yesterday', '--freeze'], ['--day', today, '--freeze'], ['--day', '2999-01-01', '--freeze'],
    ['--day', DAY, '--out', 'day.zip'], ['--day', DAY, '--freeze', 'extra']]) {
    assert.equal((await cozyJson(['archive', ...args], signedIn(api))).code, 2, args.join(' '));
  }
  assert.equal(api.asked.length, 0);
  assert.equal((await cozyJson(['archive', '--day', DAY, '--freeze'])).code, 2);
  assert.equal((await cozyJson(['archive', '--day', DAY, '--out', '/nowhere/day.ndjson'], signedIn(api))).code, 2);
});

test('a refused key, a pruned day and a server without an archive each say so', async (t) => {
  const api = await ingest(t, lines(1));
  const refused = await cozyJson(['archive', '--day', DAY, '--freeze'], {env: {COZY_PERF_URL: api.url, COZY_PERF_KEY: 'wrong-key-0123456789'}});
  assert.equal(refused.code, 4);
  assert.ok(!JSON.stringify(refused).includes('wrong-key'));
  assert.match((await cozyJson(['archive', '--day', DAY, '--freeze'], signedIn(await ingest(t, '', {status: 410})))).error, /no longer has that day/);
  assert.match((await cozyJson(['archive', '--day', DAY, '--freeze'], signedIn(await serve(t, () => null)))).error, /no archive/);
});

test('an issue id that has the shape of a photo code is still an issue id', async (t) => {
  const id = Array.from({length: 9000}, (_, n) => `PERF-${n + 1000}`).find((each) => decodePhotoCode(each).ok);
  const api = await serve(t, ({url}) => (url.pathname === `/v1/issues/${id}` ? {json: {issue: {id, severity: 'high', title: 'x'}}} : null));
  assert.equal((await cozyJson(['show', id], signedIn(api))).issue.id, id);
});
