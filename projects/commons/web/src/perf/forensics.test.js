import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createTrail, deviceFacts, faultOf, forensicsOf, readEvidence, scrub} from './forensics.js';

const {vectors} = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../packages/cozy-perf/tests/scrub-vectors.json'), 'utf8'));
let now = 0;
const at = (ms) => { now = ms; };
const clock = () => vi.spyOn(performance, 'now').mockImplementation(() => now);

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(vectors)('scrubs $in', ({in: text, out}) => {
  expect(scrub(text, 240)).toBe(out);
  expect(scrub(out, 240)).toBe(out);
});

it('puts the steps of the game and the launcher on one clock, in order', () => {
  clock();
  at(10_000);
  const trail = createTrail();
  trail.add('tap', 'bath-time');
  at(11_000);
  trail.add('frame', 'mounted');
  at(15_100);
  trail.add('offline');
  at(20_000);
  // The page of the game opened 8 s ago.
  const evidence = readEvidence({clock: 8, breadcrumbs: ['+0.5s stage:warm', '+3.0s offline', '+7.9s res-fail:engine/love.wasm']});
  expect(trail.lines(evidence)).toEqual(['+0.0s tap:bath-time', '+1.0s frame:mounted', '+2.5s stage:warm', '+5.0s offline', '+9.9s res-fail:engine/love.wasm']);
});

it('keeps the newest twelve, and leaves room for both sides', () => {
  clock();
  const trail = createTrail(0);
  for (let n = 0; n < 20; n += 1) { at(n * 1000); trail.add('own', String(n)); }
  expect(trail.lines()).toHaveLength(12);
  const lines = trail.lines(readEvidence({clock: 19, breadcrumbs: Array.from({length: 12}, (_, n) => `+${n}.0s game:${n}`)}));
  expect(lines).toHaveLength(12);
  expect(lines.filter((line) => line.includes('own:'))).toEqual(['+16.0s own:16', '+17.0s own:17', '+18.0s own:18', '+19.0s own:19']);
  trail.add('own', '19');
  expect(trail.lines().filter((line) => line.endsWith('own:19'))).toHaveLength(1);
});

it('takes nothing from a game as it comes', () => {
  for (const data of [undefined, null, {}, {breadcrumbs: 'x', errorDetail: 5, stack: {}, failedAsset: [], clock: 'x'}, {breadcrumbs: [1, null, {}, 'no time']}]) {
    expect(readEvidence(data)).toEqual({crumbs: []});
  }
  const evidence = readEvidence({
    errorDetail: `no wl.abcdef.ghijkl ${'e '.repeat(300)}`, stack: `a @ b.js:1:2\nBearer abc ${'s '.repeat(900)}`, failedAsset: 'https://x.test/arcade/w/wl.a.b/x.js?t=1',
    breadcrumbs: Array.from({length: 500}, (_, n) => `+${n}.0s ${'c '.repeat(400)}`),
  });
  expect([evidence.error_detail.length, evidence.stack.length, evidence.failed_asset, evidence.crumbs.length]).toEqual([240, 700, '/arcade/w/<ticket>/x.js', 12]);
  expect(JSON.stringify(evidence)).not.toMatch(/wl\.|abc /);
});

it('drops the oldest steps when it is too much for one beacon, however it is written', () => {
  const trail = createTrail();
  const loud = '"'.repeat(200);
  for (let n = 0; n < 12; n += 1) trail.add(`${n}`, loud);
  const evidence = readEvidence({errorDetail: loud.repeat(2), stack: loud.repeat(4), failedAsset: loud});
  const facts = forensicsOf({trail, evidence});
  expect(JSON.stringify(facts).length).toBeLessThanOrEqual(2900);
  expect(facts).not.toHaveProperty('crumbs');
  expect(facts.error_detail).toHaveLength(240);
});

it('says what kind of device it is, and nothing that names it', () => {
  vi.stubGlobal('navigator', {deviceMemory: 4, connection: {effectiveType: '4g'}, onLine: false, standalone: true, userAgent: 'secret'});
  expect(deviceFacts()).toMatch(/^\d+x\d+ dpr=1 pwa=1 mem=4g conn=4g online=0$/);
  vi.stubGlobal('navigator', {onLine: true});
  expect(deviceFacts()).toMatch(/^\d+x\d+ dpr=1 pwa=0 online=1$/);
});

it('names an error of the launcher itself', () => {
  expect(faultOf(new TypeError('Failed to fetch https://x.test/arcade/sessions?token=abc'))).toBe('TypeError: Failed to fetch /arcade/sessions');
  expect(faultOf(undefined)).toBe('Error: no message');
});
