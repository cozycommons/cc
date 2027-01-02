// @vitest-environment node
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {JSDOM, VirtualConsole} from 'jsdom';
import {decodePhotoCode, encodePhotoCode} from '@cozy/perf/photoCode.mjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {problems} from '../../../../../packages/cozy-perf/tests/schema.mjs';
import {readQr} from '../perf/readQr.js';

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

it('waits until the tab is visible again before failing on a lost WebGL context', () => {
  vi.useFakeTimers();
  try {
    const {window, told} = open();
    window.cozyLoad.ready();
    let hidden = true;
    Object.defineProperty(window.document, 'hidden', {configurable: true, get: () => hidden});
    window.document.dispatchEvent(new window.Event('webglcontextlost'));
    vi.advanceTimersByTime(10_000);
    expect(told.filter(({type}) => type === 'cozy-game-failed')).toHaveLength(0);

    hidden = false;
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    vi.advanceTimersByTime(2_900);
    expect(told.filter(({type}) => type === 'cozy-game-failed')).toHaveLength(0);
    vi.advanceTimersByTime(200);
    expect(told.filter(({type}) => type === 'cozy-game-failed')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('ignores benign ResizeObserver loop errors while still forwarding real game errors', () => {
  const {window, told} = open();
  for (const message of [
    'ResizeObserver loop completed with undelivered notifications.',
    'ResizeObserver loop limit exceeded',
  ]) {
    window.dispatchEvent(new window.ErrorEvent('error', {message, filename: `${ROOT}engine/love.js`, lineno: 1, colno: 1}));
  }
  window.cozyLoad.ready();
  for (const message of [
    'ResizeObserver loop completed with undelivered notifications.',
    'ResizeObserver loop limit exceeded',
  ]) {
    window.dispatchEvent(new window.ErrorEvent('error', {message, filename: `${ROOT}engine/love.js`, lineno: 1, colno: 1}));
  }
  expect(told.filter(({type}) => type === 'cozy-game-failed')).toHaveLength(0);

  window.dispatchEvent(new window.ErrorEvent('error', {
    error: errorOf(window, 'boom', `TypeError: boom\n    at step (${ROOT}engine/love.js:12:5)`),
    message: 'TypeError: boom',
    filename: `${ROOT}engine/love.js`,
    lineno: 12,
    colno: 5,
  }));
  const failures = told.filter(({type}) => type === 'cozy-game-failed');
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({midPlay: true, errorDetail: 'TypeError: boom engine/love.js:12:5'});
  expect(said(failures[0]).join('\n')).not.toContain('ResizeObserver');
});

describe('a game page that no launcher frames', () => {
  const INGEST = 'https://ingest.test/v1/events';
  const OUTBOX = 'cozy-load-outbox';
  const BUILD = '5a7d1c7653f0';

  // `answer` is what the ingest says, or a function that throws as a browser without a network does.
  function alone({toy = '', answer = {ok: true, status: 200}, ingest = INGEST, online = true, kept, trace, storage = true, webdriver} = {}) {
    const sent = [];
    const reply = {now: answer};
    page = new JSDOM(`<div id="cozy-load"><template>${COVER}</template></div>
      <script data-game="halo-ce" data-files='{"engine/love.js":100}' ${toy && `data-toy="${toy}"`} ${ingest && `data-ingest="${ingest}"`} data-build="${BUILD}">${SCRIPT}</script>`, {
      url: `${ROOT}index.html`, runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.performance.getEntriesByType = () => [];
        window.console.error = () => {};
        window.fetch = vi.fn(async (url, options) => {
          sent.push({url, ...options, body: JSON.parse(options.body), bytes: options.body.length});
          return typeof reply.now === 'function' ? reply.now() : reply.now;
        });
        Object.defineProperty(window.navigator, 'onLine', {get: () => online});
        if (webdriver !== undefined) Object.defineProperty(window.navigator, 'webdriver', {get: () => webdriver});
        if (trace !== undefined) window.crypto.getRandomValues = (bytes) => bytes.fill(trace);
        if (kept) window.localStorage.setItem(OUTBOX, typeof kept === 'string' ? kept : JSON.stringify(kept));
        if (!storage) Object.defineProperty(window, 'localStorage', {get() { throw new Error('refused'); }});
      },
    });
    const {window} = page;
    const cover = () => window.document.getElementById('cozy-load').shadowRoot.querySelector('.cozy-load');
    return {window, sent, reply, cover, code: () => cover().querySelector('.cozy-load-code'), outbox: () => JSON.parse(window.localStorage.getItem(OUTBOX))};
  }
  const settle = () => new Promise((done) => { setTimeout(done, 20); });
  const lost = () => { throw new TypeError('Failed to fetch'); };
  const read = (code) => readQr(code.querySelector('svg'));

  it('asks for nothing and keeps nothing when the game loads', async () => {
    const {window, sent, outbox, code} = alone();
    window.cozyLoad.plan({download: 1});
    window.cozyLoad.step('download', 0.5);
    window.cozyLoad.ready();
    window.dispatchEvent(new window.Event('online'));
    await settle();
    expect(window.fetch).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(outbox()).toBeNull();
    expect(code()).toBeNull();
  });

  it('reports nothing from an automated browser, which still gets its screen', async () => {
    const waiting = [{v: 1, id: 'a'.repeat(16), at: Date.now()}];
    const {window, sent, outbox, code, cover} = alone({webdriver: true, kept: waiting});
    const ready = vi.fn();
    window.addEventListener('cozy-load-ready', ready);
    window.cozyLoad.ready();
    window.cozyLoad.fail('The game stopped.');
    window.dispatchEvent(new window.Event('online'));
    await settle();
    expect(sent).toEqual([]);
    expect(outbox()).toEqual(waiting);
    expect(ready).toHaveBeenCalledOnce();
    expect(cover().classList.contains('is-failed')).toBe(true);
    expect(read(code())).toMatch(/^CZ-/);
    window.close();
    const person = alone({webdriver: false});
    person.window.cozyLoad.fail('The game stopped.');
    await settle();
    expect(person.sent).toHaveLength(1);
  });

  it('shows a code that a phone can read, and reports that same code with what the page saw', async () => {
    const {window, sent, outbox, code, cover} = alone();
    window.cozyLoad.plan({download: 1});
    window.cozyLoad.step('download', 0.5);
    window.dispatchEvent(new window.ErrorEvent('error', {
      error: errorOf(window, 'no love', `TypeError: no love\n    at boot (${ROOT}engine/love.js?t=1:2:3)`), message: 'no love', filename: `${ROOT}engine/love.js`, lineno: 2, colno: 3,
    }));
    window.cozyLoad.fail('The game stopped.');
    await settle();
    expect(sent).toHaveLength(1);
    const [{url, method, keepalive, credentials, headers, body: {v, events}}] = sent;
    expect({url, method, keepalive, credentials, headers, v}).toEqual({url: INGEST, method: 'POST', keepalive: true, credentials: 'omit', headers: {'Content-Type': 'text/plain'}, v: 1});
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(problems('LoadEvent', event)).toEqual([]);
    expect(event).toMatchObject({
      app: 'commons', surface: 'game', game: 'halo-ce', build: BUILD, stage: 'download', status: 'stuck', outcome: 'stuck', error_class: 'game_error',
      error_detail: 'TypeError: no love engine/love.js:2:3', stack: 'at boot (engine/love.js:2:3)', device: expect.stringMatching(/^\d+x\d+ dpr=1 pwa=0 online=1$/),
    });
    expect(event.breadcrumbs.at(-1)).toMatch(/failed:The game stopped\. at \d+%$/);
    expect(JSON.stringify(event)).not.toMatch(/wl\.|eyJ|player\.test/);
    expect(decodePhotoCode(event.photo_code)).toMatchObject({ok: true, stage: 'download', errorClass: 'game_error', tracePrefix: event.trace.slice(0, 7)});
    const time = new Date(event.at).toISOString().slice(11, 16);
    expect(read(code())).toBe(`${event.photo_code} ${time}Z 5a7d1c7`);
    expect(code().querySelector('code').textContent).toBe(`${event.photo_code} \u00b7 ${time} UTC \u00b7 build 5a7d1c7`);
    expect(cover().classList.contains('is-failed')).toBe(true);
    expect(outbox()).toBeNull();
  });

  it.each([0, 0x5a, 0xa7, 0xff])('makes the same code as the Perf library, for a trace of %i', async (trace) => {
    const {window, sent, code} = alone({trace, online: false});
    window.cozyLoad.step('warm', 0.1);
    window.cozyLoad.fail();
    await settle();
    const made = encodePhotoCode({stage: 'warm', errorClass: 'offline', trace: trace.toString(16).padStart(2, '0').repeat(8)});
    expect(sent[0].body.events[0].photo_code).toBe(made);
    expect(read(code())).toContain(`${made} `);
  });

  it('shows a child only the picture', () => {
    const {window, code} = alone({toy: 'now'});
    window.cozyLoad.fail();
    expect(read(code())).toMatch(/^CZ-/);
    expect(code().textContent).toBe('');
    expect(code().querySelector('button')).toBeNull();
  });

  it('copies the code, and says so', async () => {
    const {window, code} = alone();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(window.navigator, 'clipboard', {value: {writeText}});
    window.cozyLoad.fail();
    code().querySelector('button').click();
    await settle();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(code().querySelector('code').textContent);
    expect(code().querySelector('button').textContent).toBe('Copied');
  });

  it('reports a crash in the middle of a game, and brings its screen back', async () => {
    const {window, sent, code, cover} = alone();
    window.cozyLoad.ready();
    window.document.getElementById('cozy-load').remove();
    window.cozyLoad.fail('Engine aborted.');
    window.cozyLoad.fail('Engine aborted again.');
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0].body.events[0]).toMatchObject({stage: 'play', error_class: 'game_error', error_detail: 'Engine aborted.'});
    expect(cover().querySelector('.cozy-load-more').textContent).toBe('Engine aborted.');
    expect(read(code())).toContain(sent[0].body.events[0].photo_code);
  });

  it('keeps the screen of a crash that comes while the loading screen is still leaving', async () => {
    const {window, code} = alone();
    window.cozyLoad.ready();
    window.cozyLoad.fail('Engine aborted.');
    await new Promise((done) => { setTimeout(done, 800); });
    expect(code()).not.toBeNull();
  });

  it('takes the code away when the game carries on, and reports one stage once', async () => {
    const {window, sent, code} = alone();
    window.cozyLoad.step('warm', 0.1);
    window.cozyLoad.fail('One.');
    const first = read(code());
    window.cozyLoad.step('warm', 0.2);
    expect(code()).toBeNull();
    window.cozyLoad.fail('Two.');
    await settle();
    expect(read(code())).toBe(first);
    expect(sent).toHaveLength(1);
  });

  it('keeps a failure without a network, and sends it when the network is back', async () => {
    const {window, sent, reply, outbox} = alone({answer: lost, online: false});
    window.cozyLoad.fail();
    await settle();
    const [kept] = outbox();
    expect(kept).toMatchObject({error_class: 'offline', photo_code: expect.stringMatching(/^CZ-/)});
    reply.now = {ok: true, status: 200};
    window.dispatchEvent(new window.Event('online'));
    await settle();
    expect(sent.at(-1).body.events).toEqual([kept]);
    expect(outbox()).toBeNull();
  });

  it('sends what an earlier page kept for at most a day, and nothing older', async () => {
    const event = (id, hours) => ({v: 1, id, at: Date.now() - hours * 3600_000});
    const {sent, outbox} = alone({kept: [event('old', 25), event('one', 23), null, 7, event('two', 1)]});
    await settle();
    expect(sent.map(({body}) => body.events[0].id)).toEqual(['one', 'two']);
    expect(outbox()).toBeNull();
  });

  it.each([[400, 0], [413, 0], [422, 0], [403, 1], [429, 1], [503, 1]])('after %i keeps %i of its reports', async (status, left) => {
    const {window, sent, outbox} = alone({answer: {ok: false, status}});
    window.cozyLoad.fail();
    await settle();
    expect(sent).toHaveLength(1);
    expect(outbox()?.length ?? 0).toBe(left);
  });

  it('still reports, once, when storage is refused or holds nonsense', async () => {
    for (const options of [{storage: false}, {kept: '{nonsense'}]) {
      const {window, sent, code} = alone(options);
      window.cozyLoad.fail();
      await settle();
      expect(sent).toHaveLength(1);
      expect(code()).not.toBeNull();
      window.close();
    }
  });

  it('shows the code but sends nothing without an address to send it to', async () => {
    const {window, code, outbox} = alone({ingest: ''});
    window.cozyLoad.fail();
    await settle();
    expect(window.fetch).not.toHaveBeenCalled();
    expect(outbox()).toBeNull();
    expect(read(code())).toMatch(/^CZ-/);
  });

  it('fits one beacon however much a game says, and keeps secrets out', async () => {
    const {window, sent} = alone();
    let now = 1000;
    window.performance.now = () => now;
    for (let n = 0; n < 12; n += 1) {
      now += 300;
      window.cozyLoad.step(`step-${n}-${'"\\'.repeat(60)}`, 0.1);
    }
    window.console.error(errorOf(window, '"\\'.repeat(200), Array.from({length: 9}, () => `    at ${'"\\'.repeat(80)} (a.js:1:1)`).join('\n')));
    window.cozyLoad.fail(`Bearer abcdef123456 at ${ROOT}engine/love.js`);
    await settle();
    expect(sent[0].bytes).toBeLessThanOrEqual(4096);
    expect(problems('LoadEvent', sent[0].body.events[0])).toEqual([]);
    expect(JSON.stringify(sent[0].body)).not.toMatch(/abcdef123456|wl\.|eyJ/);
    page.window.close();
    for (const {in: text, out} of vectors) {
      const alone_ = alone();
      alone_.window.cozyLoad.fail(text);
      await settle();
      expect(alone_.sent[0].body.events[0].error_detail.replace(' @ ', '@')).toBe(out.replace(/\n/g, ' ').slice(0, 240).trim());
      alone_.window.close();
    }
  });
});
