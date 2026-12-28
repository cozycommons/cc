import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {JSDOM, VirtualConsole} from 'jsdom';
import {afterEach, expect, it} from 'vitest';

const HERE = import.meta.dirname;
const SCRIPT = readFileSync(join(HERE, '../../../backend/arcade/game_web/cozy-load.js'), 'utf8');
const {vectors} = JSON.parse(readFileSync(join(HERE, '../../../../../packages/cozy-perf/tests/scrub-vectors.json'), 'utf8'));
const ROOT = 'https://player.test/arcade/w/wl.eyJnIjoiYSJ9.c2ln/';
const HASH = 'ab'.repeat(32);
const COVER = `<div class="cozy-load"><div class="cozy-load-pops"></div><div class="cozy-load-bar"></div><p class="cozy-load-step"><span></span><b></b></p>
  <p class="cozy-load-more"></p><button class="cozy-load-again" hidden></button></div>`;
let page;

// The real script in a page of its own, framed by a launcher that only listens.
function open() {
  const [told, logged] = [[], []];
  const files = JSON.stringify({'engine/love.js': 100, 'engine/love.wasm': 900});
  page = new JSDOM(`<div id="cozy-load"><template>${COVER}</template></div>
    <script data-game="bath-time" data-files='${files}' data-blobs='{"${HASH}":"engine/love.wasm"}'>${SCRIPT}</script>`, {
    url: `${ROOT}index.html`, runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      Object.defineProperty(window, 'parent', {value: {postMessage: (data) => told.push(data)}});
      window.performance.getEntriesByType = () => [];
      window.console.error = (...args) => logged.push(args);
    },
  });
  const {window} = page;
  const fail = (text = 'The game stopped.') => { window.cozyLoad.fail(text); return told.findLast(({type}) => type === 'cozy-game-failed'); };
  return {window, told, logged, fail};
}
const errorOf = (window, message, stack) => Object.assign(new window.TypeError(message), {stack});
const said = ({breadcrumbs}) => breadcrumbs.map((line) => line.replace(/^\+\d+\.\ds /, ''));

afterEach(() => page?.window.close());

it('says nothing of what it saw until the game fails', () => {
  const {window, told, fail} = open();
  window.cozyLoad.plan({download: 5, warm: 2});
  window.cozyLoad.step('download', 0.5);
  window.cozyLoad.step('warm', 0.1);
  expect(JSON.stringify(told)).not.toMatch(/breadcrumbs|errorDetail/);
  const failure = fail();
  expect(failure).toMatchObject({game: 'bath-time', text: 'The game stopped.', errorDetail: 'The game stopped.', clock: expect.any(Number)});
  expect(failure).not.toHaveProperty('stack');
  expect(failure.breadcrumbs.every((line) => /^\+\d+\.\ds \S/.test(line))).toBe(true);
  expect(said(failure)).toEqual(['plan:download warm', 'stage:download', 'stage:warm', expect.stringMatching(/^failed:The game stopped\. at \d+%$/)]);
});

it('names the file, the error and six frames without the address or the ticket', () => {
  const {window, fail} = open();
  const lost = window.document.body.appendChild(window.document.createElement('link'));
  lost.href = `/arcade/b/${HASH}.wasm?v=1`;
  lost.dispatchEvent(new window.Event('error'));
  const stack = `TypeError: no love\n${Array.from({length: 9}, (_, n) => `    at step${n} (${ROOT}engine/love.js?v=2:${n}:7)`).join('\n')}`;
  window.dispatchEvent(new window.ErrorEvent('error', {error: errorOf(window, 'no love', stack), message: 'no love', filename: `${ROOT}engine/love.js`, lineno: 12, colno: 5}));
  const failure = fail();
  expect(failure).toMatchObject({failedAsset: 'engine/love.wasm', errorDetail: 'TypeError: no love engine/love.js:12:5'});
  expect(failure.stack.split('\n')).toEqual(Array.from({length: 6}, (_, n) => `at step${n} (engine/love.js:${n}:7)`));
  expect(said(failure).slice(0, 2)).toEqual(['res-fail:engine/love.wasm', 'error:TypeError: no love']);
  expect(JSON.stringify(failure)).not.toMatch(/wl\.|eyJ|player\.test|v=/);
});

it('reads the frames of Safari, which look like an email', () => {
  const {window, fail} = open();
  window.dispatchEvent(new window.ErrorEvent('error', {error: errorOf(window, 'x', `boot@${ROOT}index.html:3:1\n<?>.wasm-function[update]@[wasm code]\nglobal code`), message: 'x'}));
  expect(fail().stack).toBe('boot @ index.html:3:1\n<?>.wasm-function[update] @ [wasm code]');
});

it('keeps the last twelve things, and a noisy game cannot push out the rest', () => {
  const {window, logged, fail} = open();
  let now = 1000;
  window.performance.now = () => now;
  for (const name of ['connect', 'download', 'warm']) window.cozyLoad.step(name, 0.1);
  for (let n = 0; n < 50; n += 1) {
    now += 100;
    window.console.error('lost', n, {secret: 1});
  }
  expect(logged).toHaveLength(50);
  expect(logged[3]).toEqual(['lost', 3, {secret: 1}]);
  const lines = said(fail());
  expect(lines.filter((line) => line.startsWith('console.error:lost'))).toHaveLength(4);
  expect(lines).toEqual(expect.arrayContaining(['stage:connect', 'stage:download', 'stage:warm']));
  expect(lines.join()).not.toContain('secret');
  for (let n = 0; n < 30; n += 1) window.dispatchEvent(new window.Event(n % 2 ? 'online' : 'offline'));
  window.cozyLoad.step('warm', 0.2);
  expect(fail().breadcrumbs).toHaveLength(12);
});

it('watches the network, the screen and the graphics, and forgets a loss that was repaired', () => {
  const {window, fail} = open();
  for (const name of ['offline', 'online']) window.dispatchEvent(new window.Event(name));
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  for (const name of ['webglcontextlost', 'webglcontextrestored']) window.document.dispatchEvent(new window.Event(name));
  const failure = fail('Out of levels.');
  expect(said(failure).slice(0, 5)).toEqual(['offline', 'online', expect.stringMatching(/^(hidden|visible)$/), 'webgl-lost', 'webgl-restored']);
  expect(failure.errorDetail).toBe('Out of levels.');
});

it('blames an error only while it is fresh', () => {
  const {window, fail} = open();
  let now = 1000;
  window.performance.now = () => now;
  window.console.error('while saving', errorOf(window, 'disk full', ''));
  now += 60_000;
  expect(fail('The game stopped.').errorDetail).toBe('The game stopped.');
});

it('still reports when what a game throws cannot be read, and still calls the game’s own console', () => {
  const {window, logged, fail} = open();
  const trap = new Proxy({}, {get() { throw new Error('trap'); }});
  window.console.error(trap);
  window.dispatchEvent(Object.assign(new window.Event('unhandledrejection'), {reason: null}));
  expect(logged).toHaveLength(1);
  const failure = fail();
  expect(failure.text).toBe('The game stopped.');
  expect(said(failure)).toEqual(['console.error:something', 'rejection:Error: no message', expect.stringMatching(/^failed:/)]);
});

it('keeps secrets out of everything it says', () => {
  for (const {in: text, out} of vectors) {
    const {window, fail} = open();
    window.console.error(text);
    const line = said(fail()).find((each) => each.startsWith('console.error:'));
    expect(line.replace(' @ ', '@')).toBe(`console.error:${out}`.slice(0, 105).trim());
    page.window.close();
  }
});
