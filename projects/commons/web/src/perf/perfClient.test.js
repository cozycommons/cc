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

it('makes a launch id without randomUUID', () => {
  vi.stubGlobal('crypto', {getRandomValues: (bytes) => bytes.fill(255)});
  expect(makeLaunchId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
});
