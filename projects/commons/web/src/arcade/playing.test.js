import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {startPlaying, takeKilledGame} from './playing.js';

const NOTE = 'cozy-kids-playing';
const FACTS = {launchId: 'launch-1', game: 'bath-time', group: 'kids', packageDigest: null, trace: '4f3a91c07be2d568'};
const note = () => JSON.parse(localStorage.getItem(NOTE));
let visibility = 'visible';
let stop = null;
const show = (state) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); };
/** The page is gone and nothing in it ran. */
const die = () => { const left = localStorage.getItem(NOTE); stop(); stop = null; localStorage.setItem(NOTE, left); };

beforeEach(() => {
  vi.useFakeTimers({now: Date.parse('2026-12-28T10:00:00Z')});
  localStorage.clear();
  sessionStorage.clear();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => { stop?.(); stop = null; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the note alive only while the game is on the screen', () => {
  stop = startPlaying(FACTS);
  expect(note()).toMatchObject({...FACTS, startedAt: Date.now(), lastAliveAt: Date.now()});
  vi.advanceTimersByTime(40_000);
  expect(note().lastAliveAt - note().startedAt).toBe(30_000);
  show('hidden');
  expect(note()).toBeNull();
  vi.advanceTimersByTime(60_000);
  expect(note()).toBeNull();
  show('visible');
  expect(note().lastAliveAt - note().startedAt).toBe(100_000);
});

it.each(['pagehide', 'beforeunload'])('takes the note back on %s', (name) => {
  stop = startPlaying(FACTS);
  window.dispatchEvent(new Event(name));
  expect(note()).toBeNull();
});

it('takes the note back when the game is left', async () => {
  startPlaying(FACTS)();
  expect(note()).toBeNull();
  vi.advanceTimersByTime(60_000);
  expect(note()).toBeNull();
  expect(await takeKilledGame()).toBeNull();
});

it('leaves the note of a newer game alone', () => {
  const first = startPlaying(FACTS);
  stop = startPlaying({...FACTS, launchId: 'launch-2'});
  first();
  expect(note().launchId).toBe('launch-2');
});

it('tells once of a game that the device closed, and for how long it was played', async () => {
  stop = startPlaying(FACTS);
  vi.advanceTimersByTime(600_000);
  die();
  vi.advanceTimersByTime(4000);
  expect(await takeKilledGame()).toMatchObject({
    report: {outcome: 'killed', surface: 'kids', game: 'bath-time', trace: FACTS.trace, play_ms: 600_000},
    forensics: {error_detail: expect.stringMatching(/^oom_or_kill: .* 4 s before this visit$/), device: expect.stringMatching(/^\d+x\d+ dpr=/)},
  });
  expect(await takeKilledGame()).toBeNull();
});

it('does not take a game in another tab for a dead one', async () => {
  stop = startPlaying(FACTS);
  die();
  sessionStorage.clear();
  expect(await takeKilledGame()).toBeNull();
  vi.advanceTimersByTime(46_000);
  expect(await takeKilledGame()).not.toBeNull();

  const held = [{name: NOTE}];
  vi.stubGlobal('navigator', {onLine: true, locks: {request: async () => {}, query: async () => ({held})}});
  stop = startPlaying(FACTS);
  die();
  vi.advanceTimersByTime(3_600_000);
  expect(await takeKilledGame()).toBeNull();
  held.pop();
  expect(await takeKilledGame()).not.toBeNull();
});

it('holds a lock for as long as the game is open', async () => {
  let done = false;
  vi.stubGlobal('navigator', {onLine: true, locks: {request: (_name, _options, work) => work().then(() => { done = true; })}});
  const end = startPlaying(FACTS);
  await vi.advanceTimersByTimeAsync(1000);
  expect(done).toBe(false);
  end();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(true);
});

it('forgets what is old, damaged or from the future', async () => {
  const wrong = ['{', '[]', 'null', '{"game":"a"}', JSON.stringify({game: 'a', startedAt: 1, lastAliveAt: Date.now() - 86_400_001}), JSON.stringify({game: 'a', startedAt: 1, lastAliveAt: Date.now() + 90_000})];
  for (const each of wrong) {
    localStorage.setItem(NOTE, each);
    sessionStorage.clear();
    expect(await takeKilledGame()).toBeNull();
  }
});

it('keeps no note of an automated game, and leaves a person\'s note for their next visit', async () => {
  stop = startPlaying(FACTS);
  die();
  const left = localStorage.getItem(NOTE);
  vi.advanceTimersByTime(60_000);

  const request = vi.fn(async () => {});
  vi.stubGlobal('navigator', {onLine: true, webdriver: true, locks: {request, query: async () => ({held: []})}});
  expect(await takeKilledGame()).toBeNull();
  stop = startPlaying({...FACTS, launchId: 'launch-2'});
  vi.advanceTimersByTime(40_000);
  window.dispatchEvent(new Event('pagehide'));
  stop();
  stop = null;
  expect(request).not.toHaveBeenCalled();
  expect(localStorage.getItem(NOTE)).toBe(left);

  vi.unstubAllGlobals();
  expect(await takeKilledGame()).toMatchObject({report: {outcome: 'killed', trace: FACTS.trace}});
});
