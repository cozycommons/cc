import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {encodePhotoCode} from '../packages/cozy-perf/src/photoCode.mjs';
import {BUILD_ENV, DRILLS, SECRETS, TRAP, decodeQr, judge, leaksIn, mintTicket, openPerf, readBuild, readFlags} from './arcade-chaos-drill.mjs';

const APP = 'http://127.0.0.1:4000';
const TRACE = '4f3a91c07be2d568';
const CODE = encodePhotoCode({stage: 'play', errorClass: 'game_error', trace: TRACE});
const crash = (extra) => ({
  v: 1, id: 'a'.repeat(16), at: Date.now(), app: 'commons', trace: TRACE, stage: 'play', status: 'stuck', outcome: 'stuck', surface: 'kids', game: 'bath-time',
  error_class: 'game_error', photo_code: CODE, error_detail: 'TypeError: no duck', breadcrumbs: ['+0.1s tap:bath-time'], ...extra,
});
async function perfWith(events, {ticket, origin = APP} = {}) {
  const perf = await openPerf(APP);
  const body = Buffer.from(JSON.stringify({v: 1, ticket: ticket?.(perf), events}));
  const answer = await perf.receive({method: 'POST', path: '/v1/events', headers: {Origin: origin, 'Content-Type': 'text/plain'}, body});
  return {perf, answer};
}
const signed = {ticket: (perf) => perf.ticket('ann').ticket};

const PAGE = (perf) => `<meta name="cozy-build" content="" /><meta name="cozy-perf" content="${perf}" />`;
const POLICY = "default-src 'self'; frame-src https://play.example.test/arcade/frame https://play.example.test/arcade/w/; "
  + "connect-src 'self' https://api.example.test https://db.example.test/auth/v1/ https://db.example.test/rest/v1/ https://perf.example.test/v1/events";
const files = (changes = {}) => new Map(Object.entries({
  '/index.html': PAGE('https://perf.example.test/v1/events'),
  '/nginx.conf': `map $uri $route_csp {\n    default "default-src 'none'";\n    ~*^/arcade(/kids)?/?$ "${POLICY}";\n}`,
  '/.vite/manifest.json': JSON.stringify({'src/arcade/KidsArcade.jsx': {file: 'assets/KidsArcade-abcdefgh.js'}}),
  ...changes,
}).filter(([, text]) => text !== null).map(([name, text]) => [name, Buffer.from(text)]));

test('the real ingest code keeps a signed crash, cleans it, and finds it by its photo code', async () => {
  const {perf, answer} = await perfWith([crash({error_detail: 'TypeError: no duck for kid@example.com'})], signed);
  assert.equal(answer.status, 200);
  assert.deepEqual(perf.beacons[0].wrong, []);
  const {events: [event]} = await perf.code(CODE);
  assert.equal(event.verified, true);
  assert.equal(event.forensics.error_detail, 'TypeError: no duck for <email>');
  // What came over the wire is kept as it was. Otherwise the server's cleaning would hide a leak of the page.
  assert.match(perf.beacons[0].raw, /kid@example\.com/);
});

test('an event that breaks the contract is named by its field', async () => {
  const {perf, answer} = await perfWith([crash({surprise: 1, play_ms: -1})], signed);
  assert.equal(answer.status, 422);
  assert.deepEqual(perf.beacons[0].wrong, [['surprise', 'play_ms']]);
  const {stage: _stage, ...unstaged} = crash();
  assert.deepEqual((await perfWith([unstaged])).perf.beacons[0].wrong, [['stage']]);
});

test('a forged or old ticket proves nobody, and another origin is refused', async () => {
  const forged = await perfWith([crash()], {ticket: () => mintTicket('x'.repeat(64), 'ann').ticket});
  assert.equal((await forged.perf.code(CODE)).events[0].verified, false);
  assert.equal((await perfWith([crash()], {origin: 'https://evil.example'})).answer.status, 403);
});

test('a build says where its services are, and one without Perf is refused', () => {
  const build = readBuild(files());
  assert.deepEqual([build.api, build.supabase, build.perf, build.players, build.chunk], [
    'https://api.example.test', 'https://db.example.test', 'https://perf.example.test/v1/events', ['https://play.example.test'], '/assets/KidsArcade-abcdefgh.js',
  ]);
  for (const perf of ['', '%VITE_PERF_INGEST_URL%']) assert.throws(() => readBuild(files({'/index.html': PAGE(perf)})), /compiled out/);
  assert.throws(() => readBuild(files({'/nginx.conf': null})), /policy/);
  assert.throws(() => readBuild(files({'/index.html': null})), /--build/);
  assert.match(BUILD_ENV.VITE_PERF_INGEST_URL, /^http:\/\/127\.0\.0\.1:/);
});

test('a leak is seen, and what replaces a secret is not one', () => {
  const said = SECRETS.map(({text}) => text).join(' ');
  assert.equal(leaksIn(said).length, SECRETS.length);
  assert.deepEqual(leaksIn(SECRETS.map(({mark}) => mark).join(' ')), []);
  assert.deepEqual(leaksIn('one two', ['two', 'three']), ['two']);
});

test('the trap of the game is a real WebAssembly error', () => {
  const {exports} = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(TRAP)));
  assert.throws(() => exports.tick(), WebAssembly.RuntimeError);
});

test('a QR code that was changed by one module does not read as the same text', {skip: !hasQr() && 'needs npm ci in projects/commons/web'}, () => {
  const web = createRequire(new URL('../projects/commons/web/package.json', import.meta.url));
  const [{generate}, {toSvgPath}] = ['lean-qr/nano', 'lean-qr/extras/svg'].map((name) => web(name));
  const text = `${CODE} 14:02Z c0a7ed5`;
  const qr = generate(text);
  assert.equal(decodeQr({viewBox: '0 0 33 33', d: toSvgPath(qr)}), text);
  const changed = {size: qr.size, get: (x, y) => (x === 20 && y === 22 ? !qr.get(x, y) : qr.get(x, y))};
  let read = null;
  try { read = decodeQr({viewBox: '0 0 33 33', d: toSvgPath(changed)}); } catch { /* It cannot be read at all, which is fine too. */ }
  assert.notEqual(read, text);
});

function hasQr() {
  try {
    return Boolean(createRequire(new URL('../projects/commons/web/package.json', import.meta.url)).resolve('lean-qr/nano'));
  } catch {
    return false;
  }
}

test('an engine that is not here never counts as passed', () => {
  assert.equal(judge({chromium: {status: 'ok'}, webkit: {status: 'ok'}}), 'ok');
  assert.equal(judge({chromium: {status: 'ok'}, webkit: {status: 'not covered'}}), 'partial');
  assert.equal(judge({webkit: {status: 'not covered'}}), 'unknown');
  assert.equal(judge({chromium: {status: 'failed'}, webkit: {status: 'not covered'}}), 'failed');
});

test('flags pick engines and drills, and nothing else', () => {
  assert.deepEqual(readFlags([]).engines, ['chromium', 'webkit']);
  assert.deepEqual(readFlags(['--engine', 'webkit', '--drill', '4,1,4']).numbers, [4, 1]);
  assert.equal(readFlags([]).numbers.length, DRILLS.length);
  for (const args of [['--engine', 'constructor'], ['--drill', '7'], ['--drill', 'x'], ['--build', '--dist', 'dist'], ['--unknown']]) assert.throws(() => readFlags(args));
});

test('started through a link it still runs, and does not end well without a word', () => {
  const folder = mkdtempSync(join(tmpdir(), 'chaos-link-'));
  try {
    const link = join(folder, 'scripts');
    symlinkSync(fileURLToPath(new URL('.', import.meta.url)), link);
    const {status, stdout} = spawnSync(process.execPath, [join(link, 'arcade-chaos-drill.mjs'), '--drill', '7'], {encoding: 'utf8'});
    assert.equal(status, 1);
    assert.equal(JSON.parse(stdout).status, 'failed');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});
