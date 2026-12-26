import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {CODE, commons, cozy, cozyJson, folder, program, report, signedIn} from './helpers.mjs';

test('repro gives the same command for the same code, and says what it guessed', async (t) => {
  const plain = await cozyJson(['repro', CODE]);
  assert.equal(plain.repro, 'cozy perf slo --live --app kids --viewport 1024x768 --cache cold');
  assert.deepEqual(plain, await cozyJson(['repro', CODE]));
  assert.equal(plain.assumptions.length, 1);
  assert.equal(plain.conditions.stage, 'download');

  const kids = await commons(t, {newest: [report({outcome: 'stuck', cache: 'hit'})]});
  const known = await cozyJson(['repro', CODE], signedIn(kids));
  assert.equal(known.repro, 'cozy perf slo --live --app kids --game bath-time --viewport 1024x768 --cache warm');
  assert.deepEqual(known.assumptions, []);
  assert.equal(known.conditions.seen_on_build, 'a'.repeat(40));

  const lobby = await commons(t, {newest: [report({surface: 'arcade', game: 'bo1', outcome: 'session_error'})]});
  const other = await cozyJson(['repro', CODE], signedIn(lobby));
  assert.deepEqual([other.repro, other.conditions.route], ['cozy perf bench --game bo1 --mode cold', '/arcade?game=bo1']);
  assert.match((await cozyJson(['repro', 'stuck:snack-time'])).repro, /--game snack-time/);
});

test('repro refuses a game name that is not one', async (t) => {
  const api = await commons(t, {newest: [report({game: 'x; rm -rf ~'})]});
  assert.equal((await cozyJson(['repro', CODE], signedIn(api))).verdict, 'INCONCLUSIVE');
});

const BENCH = (games, status = 0) => `console.log('table'); console.log('JSON_SUMMARY:', JSON.stringify({args: process.argv.slice(2), games: ${JSON.stringify(games)}})); process.exitCode = ${status};`;

test('repro --run runs the command and takes its verdict', async (t) => {
  const api = await commons(t, {newest: [report({surface: 'arcade', game: 'bo1'})]});
  const bench = await program(t, 'run.mjs', BENCH({bo1: {failures: ['fps']}}, 1));
  const {verdict, result} = await cozyJson(['repro', CODE, '--run'], signedIn(api, {paths: {bench}}));
  assert.equal(verdict, 'FAIL');
  assert.deepEqual(result.report.args, ['--game', 'bo1', '--mode', 'cold']);
});

test('bench hands over every argument and maps what comes back', async (t) => {
  const outcome = async (source) => (await cozyJson(['bench', '--game', 'x', '--out', 'a b'], {paths: {bench: await program(t, 'run.mjs', source)}}));
  const good = await outcome(BENCH({x: {failures: [], invalid: []}}));
  assert.deepEqual([good.verdict, good.report.args], ['PASS', ['--game', 'x', '--out', 'a b']]);
  assert.equal((await outcome(BENCH({x: {failures: ['slow']}}, 1))).verdict, 'FAIL');
  assert.equal((await outcome(BENCH({x: {invalid: ['no gpu'], failures: ['slow']}}, 1))).verdict, 'INVALID');
  assert.equal((await outcome(BENCH({}, 1))).verdict, 'FAIL');
  assert.equal((await outcome("console.error('[bench] FATAL: Error: Unknown game x'); process.exitCode = 1;")).verdict, 'INVALID');
  assert.equal((await outcome("console.error('[bench] FATAL: Error: assets not found locally'); process.exitCode = 1;")).verdict, 'INCONCLUSIVE');
  assert.equal((await outcome("console.log('bo1 READY');")).output, 'bo1 READY');
  assert.equal((await cozyJson(['bench'], {paths: {bench: '/nowhere/run.mjs'}})).verdict, 'INCONCLUSIVE');
  const plain = await cozy(['bench'], {paths: {bench: await program(t, 'run.mjs', BENCH({}))}});
  assert.match(plain.out, /^table\nJSON_SUMMARY/);
});

test('query hands the SQL over as one argument, without a shell', async (t) => {
  const fridge = await program(t, 'fridge', '#!/usr/bin/env node\nconsole.log(JSON.stringify({rows: process.argv.slice(2)}));\n');
  const sql = "select '$(touch x)', \"a b\" from perf; -- `id`";
  assert.deepEqual((await cozyJson(['query', sql, '--limit', '5'], {paths: {fridge}})).result.rows, ['query', sql, '--limit', '5']);
  const broken = await program(t, 'fridge', '#!/usr/bin/env node\nconsole.log(JSON.stringify({error: "no table perf"})); process.exitCode = 1;\n');
  const {verdict, error} = await cozyJson(['query', 'select 1'], {paths: {fridge: broken}});
  assert.equal(verdict, 'INCONCLUSIVE');
  assert.match(error, /no table perf/);
  assert.match((await cozyJson(['query', 'select 1'], {paths: {fridge: '/nowhere/fridge'}})).error, /not on this computer/);
});

test('slo runs the local speed run and tells a failure from a run that never started', async (t) => {
  const dist = await folder(t);
  assert.equal((await cozyJson(['slo', '--dist', dist])).verdict, 'INCONCLUSIVE');
  await writeFile(join(dist, 'index.html'), '');
  const web = await folder(t);
  const outcome = async (source, ...args) => cozyJson(['slo', '--dist', dist, ...args], {paths: {web, slo: await program(t, 'slo.mjs', source)}});
  const GOOD = `import {writeFileSync} from 'node:fs'; import {parseArgs} from 'node:util';
    const {values} = parseArgs({options: {dist: {type: 'string'}, out: {type: 'string'}, sloMs: {type: 'string'}}});
    writeFileSync(values.out, JSON.stringify({sloMs: Number(values.sloMs), p50Ms: 1, p99Ms: 2, checks: [{name: 'zero-404s', ok: true}]}));`;
  const saved = join(web, 'result.json');
  const good = await outcome(GOOD, '--slo-ms', '4000', '--out', saved);
  assert.deepEqual([good.verdict, good.slo_ms, good.p99_ms], ['PASS', 4000, 2]);
  assert.equal(JSON.parse(await readFile(saved, 'utf8')).p99_ms, 2);
  const failed = await outcome(`console.error('Error: Check failed [zero-404s]: {"notFound":["GET /x"]}'); process.exitCode = 1;`);
  assert.deepEqual([failed.verdict, failed.checks[0].name], ['FAIL', 'zero-404s']);
  assert.equal((await outcome("console.error('Error: Timed out waiting for Bath Time'); process.exitCode = 1;")).verdict, 'FAIL');
  assert.equal((await outcome("console.error('Error: Chrome was not found.'); process.exitCode = 1;")).verdict, 'INCONCLUSIVE');
});
