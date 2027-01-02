import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import schema from '../../../../../packages/cozy-perf/schema.json';
import {makeLaunchId, postLoadReport} from './loadFacts.js';
import {createSender} from './perfClient.js';
import {createReporter} from './perfReports.js';

const INGEST = 'https://perf-ingest.example.test/v1/events';
const API = 'https://api.example.test';
const TRACE = '4f3a91c07be2d568';
const VERSION = 'd'.repeat(64);
const token = (sub) => `x.${btoa(JSON.stringify({sub})).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')}.x`;
const report = (extra = {}) => ({outcome: 'painted', surface: 'kids', game: 'bath-time', trace: TRACE, ready_ms: 800, first_frame_ms: 900, ...extra});
const outbox = () => JSON.parse(localStorage.getItem('cozy.perf.outbox.v1') || '[]');
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
let ticketAnswer;
const CHUNK = {trace: TRACE, stage: 'chunk', status: 'error', error_class: 'chunk_load', photo_code: 'CZ-TMY2-1YS3', surface: 'commons'};
let senders;
function make(endpoint = INGEST) {
  const sender = createSender(endpoint);
  senders.push(sender);
  return {...createReporter(sender), emit: sender.emit};
}
const calls = (url) => fetch.mock.calls.filter(([to]) => to === url);
const beacons = () => calls(INGEST).map(([, {body}]) => JSON.parse(body));
const events = () => beacons().flatMap((beacon) => beacon.events);

beforeEach(() => {
  senders = [];
  localStorage.clear();
  window.history.replaceState(null, '', '/arcade/kids');
  ticketAnswer = () => ({ok: true, status: 200, json: async () => ({ticket: 'pt1.a.b', expires_at: Date.now() / 1000 + 86_400})});
  vi.stubGlobal('fetch', vi.fn(async (url) => (url === INGEST ? {ok: true, status: 200} : ticketAnswer())));
});
afterEach(() => {
  senders.forEach((each) => each.close());
  vi.unstubAllGlobals();
});

describe('the second copy of a load report', () => {
  it('is not made until an address is set', async () => {
    for (const endpoint of ['', null]) {
      const reporter = make(endpoint);
      reporter.loadReport({api: API, token: token('a'), report: report()});
      reporter.emit(CHUNK);
    }
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage).toHaveLength(0);
  });

  it('carries a ticket, and says no more than the contract allows', async () => {
    const reporter = make();
    for (const outcome of schema.outcomes) {
      reporter.loadReport({api: API, token: token('a'), report: report({outcome, launch_id: 'x', browser: 'Chrome 1', error: 'private text', connection: '4g', cache: 'hit', package: VERSION})});
    }
    await settle();
    expect(calls(`${API}/arcade/perf-ticket`)).toHaveLength(1);
    expect(beacons().every((beacon) => beacon.ticket === 'pt1.a.b' && beacon.v === 1)).toBe(true);
    expect(events().map((event) => event.outcome)).toEqual(schema.outcomes);
    const {required, properties} = schema.LoadEvent;
    for (const event of events()) {
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(event)));
      expect(Object.keys(event)).toEqual(expect.arrayContaining(required));
      expect(schema.stages).toContain(event.stage);
      expect(schema.statuses).toContain(event.status);
      expect(event).toMatchObject({app: 'commons', surface: 'kids', game: 'bath-time', trace: TRACE});
    }
    const [, {headers, credentials}] = calls(INGEST)[0];
    expect([headers, credentials]).toEqual([{'Content-Type': 'text/plain'}, 'omit']);
    expect(JSON.stringify(calls(INGEST))).not.toMatch(/private text|Bearer/);
  });

  it('says how long each stage took, to the inbox only', async () => {
    const reporter = make();
    reporter.loadReport({api: API, token: null, report: report(), stages: {connect_ms: 120.4, download_ms: 900_000, warm_ms: -1}});
    await settle();
    expect(events()).toMatchObject([{connect_ms: 120, download_ms: 300_000, warm_ms: 0}]);
  });

  it('sends the checks behind a blank frame without copying free text into Perf', async () => {
    const checks = {
      session_ms: 345, probe: 'api_only', api_probe_ms: 82, game_probe_ms: 310, game_status: 503,
      cover: 'missing', browser: 'Safari 27', nav_type: 'reload', retries: 1, page_age_s: 480,
    };
    make().loadReport({api: API, report: report({...checks, outcome: 'stuck', error: 'private text'})});
    await settle();
    expect(events()).toMatchObject([checks]);
    expect(events()[0]).not.toHaveProperty('error');
  });

  it('takes the stage and the error from the photo code', async () => {
    make().loadReport({api: API, token: null, report: report({outcome: 'stuck', photo_code: 'CZ-CJF7-A8W5'})});
    await settle();
    expect(events()).toMatchObject([{stage: 'download', error_class: 'stalled', status: 'stuck', photo_code: 'CZ-CJF7-A8W5'}]);
  });

  it('goes without a ticket for someone signed out, and when the API gives none', async () => {
    const reporter = make();
    reporter.loadReport({api: API, token: null, report: report()});
    await settle();
    expect(calls(`${API}/arcade/perf-ticket`)).toHaveLength(0);
    ticketAnswer = () => { throw new TypeError('Failed to fetch'); };
    reporter.loadReport({api: API, token: token('a'), report: report()});
    await settle();
    ticketAnswer = () => ({ok: false, status: 503});
    reporter.loadReport({api: API, token: token('a'), report: report()});
    await settle();
    expect(calls(`${API}/arcade/perf-ticket`)).toHaveLength(1);
    expect(beacons().map((beacon) => beacon.ticket)).toEqual([undefined, undefined, undefined]);
  });

  it('keeps the ticket for the next visit, and never uses it for another person', async () => {
    make().loadReport({api: API, token: token('a'), report: report()});
    await settle();
    make().loadReport({api: API, token: token('a'), report: report()});
    await settle();
    expect(calls(`${API}/arcade/perf-ticket`)).toHaveLength(1);
    ticketAnswer = () => ({ok: true, status: 200, json: async () => ({ticket: 'pt1.b.b', expires_at: Date.now() / 1000 + 86_400})});
    make().loadReport({api: API, token: token('b'), report: report()});
    await settle();
    expect(beacons().map((beacon) => beacon.ticket)).toEqual(['pt1.a.b', 'pt1.a.b', 'pt1.b.b']);
  });

  it('distinguishes the first observed paint from failed tries and repeat launches', async () => {
    const reporter = make();
    for (const [id, outcome] of [[1, 'stuck'], [2, 'ready'], [2, 'painted'], [3, 'stuck']]) {
      reporter.loadReport({api: API, report: report({outcome, trace: String(id).padStart(16, '0'), package: VERSION})});
    }
    await settle();
    expect(events().map((event) => event.prior_paint)).toEqual([false, false, false, true]);
  });

  it('says a package was thrown out of the cache only when this browser had it', async () => {
    const reporter = make();
    const send = (trace, cache, extra) => reporter.loadReport({api: API, token: null, report: report({trace, cache, package: VERSION, ...extra})});
    send('0000000000000001', 'miss', {outcome: 'ready'});
    send('0000000000000001', 'miss');
    send('0000000000000002', 'hit');
    send('0000000000000003', 'miss');
    send('0000000000000004', 'miss', {game: 'snack-time'});
    send('0000000000000005', 'miss', {package: 'e'.repeat(64)});
    send('0000000000000006', 'miss', {package: null});
    await settle();
    expect(events().map((event) => event.cache)).toEqual(['miss', 'miss', 'hit', 'evicted', 'miss', 'miss', 'miss']);
  });

  it('waits on pages that may not connect to it, and leaves from the next one', async () => {
    window.history.replaceState(null, '', '/account');
    make().emit(CHUNK);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(outbox()).toHaveLength(1);
    window.history.replaceState(null, '', '/arcade');
    make().loadReport({api: API, token: null, report: report()});
    await settle();
    expect(events()).toMatchObject([CHUNK, {outcome: 'painted'}]);
    expect(outbox()).toEqual([]);
  });

  it('never sends or queues events on Canvas preview routes or fixtures', async () => {
    for (const url of ['/__canvas', '/canvas/dice', '/dice?__canvas_fixture=dice.player']) {
      window.history.replaceState(null, '', url);
      const sender = createSender(INGEST);
      senders.push(sender);
      sender.emit(CHUNK);
      sender.flush();
      sender.leave();
    }
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(outbox()).toEqual([]);
  });
});

describe('how a load failed', () => {
  const forensics = {error_detail: 'TypeError: no', failed_asset: 'engine/love.wasm', stack: undefined, breadcrumbs: ['+0.0s tap:bath-time'], device: '390x844'};
  const FAILED = {outcome: 'stuck', photo_code: 'CZ-CJF7-A8W5'};

  it('goes to the inbox with a failure, never with a good load, and never to the API', async () => {
    const reporter = make();
    reporter.loadReport({api: API, report: report(FAILED), forensics});
    reporter.loadReport({api: API, report: report(), forensics});
    await settle();
    expect(events()[0]).toMatchObject({photo_code: 'CZ-CJF7-A8W5', error_detail: 'TypeError: no', failed_asset: 'engine/love.wasm', breadcrumbs: ['+0.0s tap:bath-time'], device: '390x844'});
    expect(events()[0]).not.toHaveProperty('stack');
    expect(events()[1]).not.toHaveProperty('error_detail');
    postLoadReport({api: API, token: 'secret', report: report(FAILED), forensics});
    const [[, {body}]] = calls(`${API}/arcade/telemetry/load`);
    expect(body).not.toMatch(/TypeError|breadcrumbs|390x844/);
  });

  it('says which game the device closed, on the build it was played on', async () => {
    make().loadReport({api: API, report: {outcome: 'killed', surface: 'kids', game: 'bath-time', trace: TRACE, build: 'abc1234', play_ms: 7_200_000}, forensics: {error_detail: 'oom_or_kill: x'}});
    await settle();
    expect(events()).toMatchObject([{outcome: 'killed', status: 'error', stage: 'play', error_class: 'unknown', build: 'abc1234', play_ms: 7_200_000, error_detail: 'oom_or_kill: x', trace: TRACE}]);
  });

  it('waits without a network, and goes with its ticket and the same photo code when it is back', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    make().loadReport({api: API, token: token('a'), report: report(FAILED), forensics});
    await settle();
    expect(outbox()).toMatchObject([{photo_code: 'CZ-CJF7-A8W5', error_detail: 'TypeError: no'}]);
    expect(JSON.stringify(outbox())).not.toContain('pt1.');
    fetch.mockReset().mockImplementation(answer);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(beacons()).toMatchObject([{ticket: 'pt1.a.b', events: [{photo_code: 'CZ-CJF7-A8W5'}]}]);
    expect(outbox()).toEqual([]);
    online.mockRestore();
  });

  it('is sent on the next visit, and nothing is asked when nothing waits', async () => {
    make().flush({api: API, token: token('a')});
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    const old = {v: 1, id: 'a'.repeat(16), app: 'commons', trace: TRACE, status: 'stuck', stage: 'warm', photo_code: 'CZ-CJF7-A8W5'};
    localStorage.setItem('cozy.perf.outbox.v1', JSON.stringify([{...old, at: Date.now() - 1000}, {...old, id: 'b'.repeat(16), at: Date.now() - 90_000_000}]));
    make().flush({api: API, token: token('a')});
    await settle();
    expect(beacons()).toMatchObject([{ticket: 'pt1.a.b', events: [{id: 'a'.repeat(16), photo_code: 'CZ-CJF7-A8W5'}]}]);
    expect(events()).toHaveLength(1);
    expect(outbox()).toEqual([]);
  });

  it('outlives any number of good loads without a network', async () => {
    fetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    const reporter = make();
    reporter.loadReport({api: API, report: report(FAILED)});
    for (let n = 0; n < 30; n += 1) reporter.loadReport({api: API, report: report()});
    await settle();
    expect(outbox()).toHaveLength(20);
    expect(outbox()[0].photo_code).toBe('CZ-CJF7-A8W5');
  });

  it('fits a closing page: what is too large for one beacon waits for the next visit', () => {
    const large = Array.from({length: 4}, (_, n) => ({id: String(n), stack: 'x'.repeat(1500)}));
    localStorage.setItem('cozy.perf.outbox.v1', JSON.stringify(large));
    const sendBeacon = vi.fn();
    vi.stubGlobal('navigator', {sendBeacon});
    const sender = createSender(INGEST);
    sender.leave();
    const [[, body]] = sendBeacon.mock.calls;
    expect(body.length).toBeLessThanOrEqual(4096);
    expect(JSON.parse(body).events.map(({id}) => id)).toEqual(['2', '3']);
    expect(outbox()).toHaveLength(4);
  });
});

it('still sends the first copy to the API, with only what the API knows', () => {
  postLoadReport({api: API, token: 'secret', report: {...report(), launch_id: 'x', ready_ms: 800.4, game: 'bath-time', error: null}});
  postLoadReport({api: API, token: null, report: report()});
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, {body}] = fetch.mock.calls[0];
  expect(url).toBe(`${API}/arcade/telemetry/load`);
  expect(JSON.parse(body)).toMatchObject({ready_ms: 800, outcome: 'painted'});
  expect(JSON.parse(body)).not.toHaveProperty('error');
});

it.each([[true, 0], [false, 1], [undefined, 1]])('with navigator.webdriver %s, a load and a play failure are each sent %i times', async (webdriver, times) => {
  vi.stubGlobal('navigator', {userAgent: '', onLine: true, webdriver});
  postLoadReport({api: API, token: 'secret', report: report()});
  expect(calls(`${API}/arcade/telemetry/load`)).toHaveLength(times);
  const reporter = make();
  reporter.loadReport({api: API, report: report()});
  reporter.playIncident({api: API, report: {trace: TRACE, game: 'bath-time', error_class: 'gpu'}});
  await settle();
  expect(events()).toHaveLength(times * 2);
  expect(outbox()).toEqual([]);
});

describe('what a person left in the outbox', () => {
  const LEFT = {v: 1, id: 'a'.repeat(16), app: 'commons', trace: TRACE, status: 'stuck', stage: 'warm', photo_code: 'CZ-CJF7-A8W5'};
  const seed = () => {
    const raw = JSON.stringify([{...LEFT, at: Date.now() - 1000}]);
    localStorage.setItem('cozy.perf.outbox.v1', raw);
    return raw;
  };

  it('is neither sent nor changed by an automated visit, and goes with the next person', async () => {
    const raw = seed();
    const sendBeacon = vi.fn();
    vi.stubGlobal('navigator', {userAgent: '', onLine: true, webdriver: true, sendBeacon});
    const reporter = make();
    reporter.flush({api: API, token: token('a')});
    reporter.loadReport({api: API, token: token('a'), report: report()});
    reporter.emit(CHUNK);
    senders[0].flush();
    senders[0].leave();
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(localStorage.getItem('cozy.perf.outbox.v1')).toBe(raw);

    vi.stubGlobal('navigator', {userAgent: '', onLine: true, webdriver: false, sendBeacon});
    make().flush({api: API, token: token('a')});
    await settle();
    expect(events()).toMatchObject([{id: LEFT.id, photo_code: LEFT.photo_code}]);
    expect(outbox()).toEqual([]);
  });

  it.each([[true, 0], [false, 1]])('on pagehide with navigator.webdriver %s, goes in %i beacons', async (webdriver, times) => {
    const raw = seed();
    const sendBeacon = vi.fn();
    vi.stubGlobal('navigator', {userAgent: '', onLine: true, webdriver, sendBeacon});
    vi.stubEnv('VITE_PERF_INGEST_URL', INGEST);
    vi.resetModules();
    const {sender} = await import('./perfClient.js');
    try {
      window.dispatchEvent(new Event('pagehide'));
      expect(sendBeacon).toHaveBeenCalledTimes(times);
      expect(localStorage.getItem('cozy.perf.outbox.v1')).toBe(raw);
    } finally {
      window.removeEventListener('pagehide', sender.leave);
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

it('makes a launch id without randomUUID', () => {
  vi.stubGlobal('crypto', {getRandomValues: (bytes) => bytes.fill(255)});
  expect(makeLaunchId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
});

describe('in-game play incidents', () => {
  it('emits only schema-valid LoadEvent keys, strips URLs and tokens, enforces length limits, and omits outcome', async () => {
    const reporter = make();
    const longPath = `${'dir/'.repeat(55)}sprite.png`;
    reporter.playIncident({
      api: API,
      token: token('a'),
      report: {
        trace: TRACE,
        game: 'marble-run',
        surface: 'kids',
        outcome: 'stuck',
        error_class: 'network',
        play_ms: 999_999_999,
        error_detail: `Fetch failed at https://cdn.example.test/game/level.json?token=secret123&sig=abc ${'x '.repeat(200)}`,
        stack: `Error: boom\n  at load (https://cdn.example.test/arcade/w/wl.abc123.def456/main.js?sig=1:10:2)\n${'a '.repeat(500)}`,
        failed_asset: 'https://signed-cdn.example.test/arcade/w/wl.abc123.def456/assets/hero.png?X-Amz-Signature=deadbeef#top',
        build: 'abc1234',
        disallowed_extra: 'must not appear',
      },
      forensics: {
        device: `390x844 dpr=3 pwa=1 ${'d '.repeat(80)}`,
        breadcrumbs: Array.from({length: 16}, (_, n) => `+${n}.0s play:step-${n} ${'b '.repeat(80)}`),
        outcome: 'stuck',
        secret_field: 'must not appear',
      },
    });
    reporter.playIncident({
      api: API,
      token: token('a'),
      report: {
        trace: 'not-a-trace',
        game: 'INVALID GAME!',
        surface: 'invalid',
        error_class: 'not_allowed',
        play_ms: -42,
        failed_asset: `//cdn.example.test/${longPath}?token=secret`,
        build: 'not-a-sha',
      },
    });
    await settle();

    const emitted = events();
    expect(emitted).toHaveLength(2);
    const {required, properties} = schema.LoadEvent;
    for (const event of emitted) {
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(event)));
      expect(Object.keys(event)).toEqual(expect.arrayContaining(required));
      expect(schema.stages).toContain(event.stage);
      expect(schema.statuses).toContain(event.status);
      expect(schema.errorClasses).toContain(event.error_class);
      expect(schema.surfaces).toContain(event.surface);
      expect(event).not.toHaveProperty('outcome');
      expect(event).not.toHaveProperty('disallowed_extra');
      expect(event).not.toHaveProperty('secret_field');
    }

    const [first, second] = emitted;
    expect(first).toMatchObject({
      trace: TRACE,
      stage: 'play',
      status: 'error',
      error_class: 'network',
      surface: 'kids',
      game: 'marble-run',
      play_ms: 86_400_000,
      build: 'abc1234',
      failed_asset: '/arcade/w/<ticket>/assets/hero.png',
    });
    expect(first.error_detail.length).toBeLessThanOrEqual(240);
    expect(first.stack.length).toBeLessThanOrEqual(700);
    expect(first.failed_asset.length).toBeLessThanOrEqual(160);
    expect(first.device.length).toBeLessThanOrEqual(120);
    expect(first.breadcrumbs).toHaveLength(12);
    expect(first.breadcrumbs.every((line) => line.length <= 120)).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(/signed-cdn|cdn\.example|secret123|X-Amz-Signature|wl\.abc123|deadbeef|must not appear/);

    expect(second).toMatchObject({
      stage: 'play',
      status: 'error',
      error_class: 'game_error',
      surface: 'kids',
      play_ms: 0,
    });
    expect(second.trace).toMatch(/^[0-9a-f]{16}$/);
    expect(second).not.toHaveProperty('game');
    expect(second).not.toHaveProperty('build');
    expect(second.failed_asset.length).toBeLessThanOrEqual(160);
    expect(second.failed_asset).toMatch(/^\/dir\//);
    expect(second.failed_asset).not.toMatch(/cdn\.example|token=secret|\?/);
  });

  it('accepts each allowed play error_class and falls back to game_error for others', async () => {
    const reporter = make();
    for (const errorClass of ['js_error', 'game_error', 'gpu', 'network', 'bad_data', 'timeout', 'unknown']) {
      reporter.playIncident({api: API, token: null, report: {trace: TRACE, game: 'bath-time', error_class: errorClass, play_ms: 1200.6}});
    }
    await settle();
    expect(events().map((event) => event.error_class)).toEqual(['js_error', 'game_error', 'gpu', 'network', 'bad_data', 'game_error', 'game_error']);
    expect(events().every((event) => event.play_ms === 1201 && !('outcome' in event))).toBe(true);
  });

  it('scrubs relative share codes and 221-char launch tickets before truncation while preserving filenames', async () => {
    const reporter = make();
    const shareCode = 'AbCdEf1234567890';
    const launchTicket = `wl.${'x'.repeat(218)}`;
    const sharePath = `arcade/s/${shareCode}/audio/cat.mp3`;
    const ticketPath = `arcade/w/${launchTicket}/audio/cat.mp3`;
    reporter.playIncident({
      api: API,
      token: null,
      report: {
        trace: TRACE,
        game: 'bath-time',
        error_class: 'network',
        failed_asset: sharePath,
        error_detail: `404 loading ${sharePath}`,
        stack: `at play (${sharePath}:1:2)`,
      },
    });
    reporter.playIncident({
      api: API,
      token: null,
      report: {
        trace: TRACE,
        game: 'bath-time',
        error_class: 'network',
        failed_asset: ticketPath,
        error_detail: `404 loading ${ticketPath}`,
        stack: `at play (${ticketPath}:1:2)`,
      },
    });
    await settle();
    const [shareEvent, ticketEvent] = events();
    expect(shareEvent).toMatchObject({
      failed_asset: 'arcade/s/<ticket>/audio/cat.mp3',
      error_detail: '404 loading arcade/s/<ticket>/audio/cat.mp3',
      stack: 'at play (arcade/s/<ticket>/audio/cat.mp3:1:2)',
    });
    expect(ticketEvent).toMatchObject({
      failed_asset: 'arcade/w/<ticket>/audio/cat.mp3',
      error_detail: '404 loading arcade/w/<ticket>/audio/cat.mp3',
      stack: 'at play (arcade/w/<ticket>/audio/cat.mp3:1:2)',
    });
    expect(JSON.stringify([shareEvent, ticketEvent])).not.toMatch(/AbCdEf1234567890|wl\.|xxxxx/);
  });
});
