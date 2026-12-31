import React from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {BrowserRouter, Route, Routes} from 'react-router-dom';
import KidsArcade from './KidsArcade.jsx';

const session = vi.hoisted(() => ({user: {id: 'alice'}, access_token: 'test-token'}));
const supabase = vi.hoisted(() => ({
  auth: {
    getSession: async () => ({data: {session}}),
    onAuthStateChange: () => ({data: {subscription: {unsubscribe() {}}}}),
  },
}));
vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase})}));
vi.mock('../api', () => ({getUrl: () => 'http://localhost:8000'}));

const GAMES = ['pizza-oven', ...Array.from({length: 20}, (_, i) => `game-${i}`)]
  .map((id) => ({id, title: id, kind: 'web_bundle', group: 'Kids'}));
const PRELOAD = [`/arcade/b/${'b'.repeat(64)}.js`, `/arcade/b/${'c'.repeat(64)}.js`];

let locked;
let launches;
let serve;

const ticket = (game, name = game) => ({
  ok: true,
  json: async () => ({game, kind: 'web_bundle', launch_url: `http://localhost:8000/arcade/w/wl.${name}.x/`, expires_at: Date.now() / 1000 + 12 * 3600}),
});
const busy = () => ({ok: false, status: 503, json: async () => ({detail: 'Busy'})});

// Like a real request: it ends when it is called off.
function launchRequest(game, signal) {
  const launch = {game, open: true};
  launches.push(launch);
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { launch.open = false; reject(new DOMException('Aborted', 'AbortError')); });
    launch.answer = (reply = ticket(game)) => { launch.open = false; resolve(reply); };
    serve?.(launch);
  });
}

beforeEach(() => {
  localStorage.clear();
  locked = false;
  launches = [];
  serve = (launch) => launch.answer();
  vi.useFakeTimers({shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'Date']});
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (url.endsWith('/arcade/sessions')) return launchRequest(JSON.parse(options.body).game, options.signal);
    const body = {
      '/arcade/package': {version: 'a'.repeat(64), games: GAMES, kids_preload: PRELOAD},
      '/arcade/profile': {kids: {hidden_ids: [], hold_to_exit: locked, muted: true, preset: 'all'}},
      '/fridge/library': {items: []},
    }[new URL(url).pathname];
    return {ok: true, json: async () => body || {}};
  }));
  window.history.replaceState(null, '', '/arcade');
  window.history.pushState(null, '', '/arcade/kids');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
// jsdom moves through history on its own real timer.
const settle = () => act(async () => {
  await new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
  await vi.advanceTimersByTimeAsync(0);
});
const goBack = async () => { window.history.back(); await wait(5); await settle(); };
// Plain selectors: finding every button by role takes most of a second on this page.
const games = (within = document) => [...within.querySelectorAll('button[aria-label^="Play "]')];
const play = (id, within) => games(within).find((button) => button.ariaLabel === `Play ${id}`);
const homeButton = () => document.querySelector('.kids-exit-btn');
const again = () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Try again');
const frames = () => [...document.querySelectorAll('.kids-frame')];
const waitingCover = () => document.querySelector('.cozy-load');
const say = (type) => act(async () => {
  window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frames()[0].contentWindow, data: {type}}));
});

async function openShelf() {
  const view = render(
    <BrowserRouter>
      <Routes>
        <Route path="/arcade" element={<p>Portal</p>} />
        <Route path="/arcade/kids" element={<KidsArcade />} />
      </Routes>
    </BrowserRouter>,
  );
  await wait();
  await wait(400);
  expect(play('pizza-oven')).toBeInTheDocument();
  return view;
}

describe('opening a game', () => {
  it('opens a game whose ticket is ready without waiting', async () => {
    await openShelf();
    fireEvent.pointerDown(play('pizza-oven'));
    await wait();
    fireEvent.click(play('pizza-oven'));
    await act(async () => {});
    expect(frames()).toHaveLength(1);
    expect(launches).toHaveLength(1);
  });

  it('gets a game from More games ready on touch, like the ones in the meadow', async () => {
    serve = null;
    await openShelf();
    const tile = play('game-12', document.querySelector('.kw-world'));
    fireEvent.pointerDown(tile);
    await wait();
    expect(launches.map(({game}) => game)).toEqual(['game-12']);
    launches[0].answer();
    await wait();
    fireEvent.click(tile);
    await act(async () => {});
    expect(frames()).toHaveLength(1);
    expect(launches).toHaveLength(1);
  });

  it('fetches shared scripts from a page on the games’ own origin', async () => {
    await openShelf();
    const warm = document.querySelector('.kids-warm');
    expect(warm.getAttribute('src')).toBe(`http://localhost:8000/arcade/w/kids-warm#${PRELOAD.join()}`);
    expect(warm.hidden).toBe(true);
    expect(document.head.querySelector('link[rel="prefetch"]')).toBeNull();
    fireEvent.click(play('pizza-oven'));
    await wait();
    expect(document.querySelector('.kids-warm')).toBe(warm);
  });
});

describe('a launch that hangs or fails', () => {
  it('has a way home from the moment the cover shows, and a late answer opens nothing', async () => {
    serve = null;
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait(1300);
    expect(waitingCover()).toBeInTheDocument();
    const late = launches[0];
    fireEvent.click(homeButton());
    expect(waitingCover()).toBeNull();
    expect(late.open).toBe(false);
    late.answer();
    await wait(40000);
    expect(frames()).toHaveLength(0);
    expect(document.querySelector('.kids-notice')).toBeNull();

    serve = (launch) => launch.answer();
    fireEvent.click(play('game-1'));
    await wait();
    expect(frames().map((frame) => frame.title)).toEqual(['game-1 game']);
  });

  it('lets go of a touch-warmed request that never answered', async () => {
    serve = null;
    await openShelf();
    fireEvent.pointerDown(play('pizza-oven'));
    fireEvent.click(play('pizza-oven'));
    await wait(1300);
    fireEvent.click(homeButton());
    await wait(400);
    serve = (launch) => launch.answer();
    fireEvent.click(play('pizza-oven'));
    await wait();
    expect(launches).toHaveLength(2);
    expect(frames()).toHaveLength(1);
  });

  it.each([
    ['Home', () => fireEvent.click(homeButton()), 0],
    ['Try again', () => fireEvent.click(again()), 1],
    ['leaving the page', (view) => view.unmount(), 0],
  ])('calls off a touch-warmed request on %s', async (_name, leave, stillOpen) => {
    serve = null;
    const view = await openShelf();
    fireEvent.pointerDown(play('pizza-oven'));
    await wait();
    fireEvent.click(play('pizza-oven'));
    await wait(4500);
    expect(launches).toHaveLength(1);
    leave(view);
    await wait();
    expect(launches[0].open).toBe(false);
    expect(launches.filter(({open}) => open)).toHaveLength(stillOpen);
  });

  it('calls off requests warmed by touching games the child did not open', async () => {
    serve = null;
    const view = await openShelf();
    fireEvent.pointerDown(play('game-1'));
    fireEvent.pointerDown(play('pizza-oven'));
    await wait();
    fireEvent.click(play('pizza-oven'));
    await wait();
    expect(launches.filter(({open}) => open).map(({game}) => game)).toEqual(['pizza-oven']);
    launches[1].answer();
    await wait();
    expect(frames().map((frame) => frame.title)).toEqual(['pizza-oven game']);
    fireEvent.pointerDown(homeButton());
    await wait();
    fireEvent.pointerDown(play('game-2'));
    await wait();
    view.unmount();
    await wait();
    expect(launches.filter(({open}) => open)).toEqual([]);
  });

  it.each([[true], [false]])('calls off a request whose answer is still being read (touched first: %s)', async (touched) => {
    let signal;
    const usual = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => {
      if (!url.endsWith('/arcade/sessions')) return usual(url, options);
      signal = options.signal;
      return Promise.resolve({ok: true, json: () => new Promise(() => {})});
    });
    await openShelf();
    if (touched) fireEvent.pointerDown(play('pizza-oven'));
    await wait();
    fireEvent.click(play('pizza-oven'));
    await wait(1300);
    expect(signal.aborted).toBe(false);
    fireEvent.click(homeButton());
    expect(signal.aborted).toBe(true);
  });

  it.each([[true], [false]])('never lets a late answer replace a newer ticket (touched first: %s)', async (touched) => {
    // An answer that was already on its way in when the request was called off.
    let late;
    serve = null;
    const usual = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => {
      if (late || !url.endsWith('/arcade/sessions')) return usual(url, options);
      return Promise.resolve({ok: true, json: () => new Promise((resolve) => { late = async () => resolve(await ticket('pizza-oven', 'old').json()); })});
    });
    await openShelf();
    if (touched) fireEvent.pointerDown(play('pizza-oven'));
    await wait();
    fireEvent.click(play('pizza-oven'));
    await wait(1300);
    fireEvent.click(homeButton());
    await wait(400);
    serve = (launch) => launch.answer(ticket('pizza-oven', 'new'));
    fireEvent.pointerDown(play('pizza-oven'));
    await wait();
    await act(late);
    await wait();
    fireEvent.click(play('pizza-oven'));
    await wait();
    expect(launches).toHaveLength(1);
    expect(frames()[0].getAttribute('src')).toContain('/wl.new.x/');
  });

  it('offers another go on the cover once it is slow, with one request at a time', async () => {
    serve = null;
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait(1300);
    expect(again()).toBeUndefined();
    await wait(3000);
    const button = again();
    for (let i = 0; i < 10; i += 1) fireEvent.click(button);
    await wait();
    expect(launches.filter(({open}) => open)).toHaveLength(1);
    expect(waitingCover()).toBeInTheDocument();
    launches.at(-1).answer();
    await wait();
    expect(frames()).toHaveLength(1);
  });

  it('comes back to the shelf after a 503, and a mashed Try again opens the game once', async () => {
    serve = (launch) => launch.answer(busy());
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait(1000);
    expect(screen.queryByText('Busy')).toBeNull();
    expect(screen.getByText(/The game did not open/)).toBeInTheDocument();
    expect(waitingCover()).toBeNull();
    launches = [];
    serve = (launch) => launch.answer();
    const button = again();
    for (let i = 0; i < 10; i += 1) fireEvent.click(button);
    await wait();
    expect(launches).toHaveLength(1);
    expect(frames()).toHaveLength(1);
  });
});

describe('Back', () => {
  it('leaves the game for the meadow, and only then the shelf', async () => {
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait();
    expect(frames()).toHaveLength(1);
    await goBack();
    expect(frames()).toHaveLength(0);
    expect(play('pizza-oven')).toBeInTheDocument();
    await goBack();
    expect(screen.getByText('Portal')).toBeInTheDocument();
  });

  it('calls off a game that is still being asked for', async () => {
    serve = null;
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait(1300);
    await goBack();
    expect(waitingCover()).toBeNull();
    expect(launches[0].open).toBe(false);
    expect(play('pizza-oven')).toBeInTheDocument();
  });

  it('takes the game’s entry away again on Home, so the next Back leaves the shelf', async () => {
    await openShelf();
    for (const id of ['pizza-oven', 'game-1', 'game-2']) {
      fireEvent.click(play(id));
      await wait();
      fireEvent.pointerDown(homeButton());
      fireEvent.pointerUp(window);
      await wait(400);
      await settle();
    }
    await goBack();
    expect(screen.getByText('Portal')).toBeInTheDocument();
  });

  it('keeps a locked game open while it is played, and says how to leave', async () => {
    locked = true;
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait();
    await say('cozy-game-ready');
    const frame = frames()[0];
    for (let i = 0; i < 3; i += 1) {
      await goBack();
      await wait(5);
      await settle();
      expect(frames()[0]).toBe(frame);
      expect(screen.getByText('Hold the house to go home')).toBeInTheDocument();
      expect(window.location.pathname).toBe('/arcade/kids');
    }
    await wait(1200);
    expect(screen.queryByText('Hold the house to go home')).toBeNull();
    fireEvent.pointerDown(homeButton());
    await wait(1300);
    expect(frames()).toHaveLength(0);
  });

  it('does not lock a child into a game that never opened', async () => {
    locked = true;
    await openShelf();
    fireEvent.click(play('pizza-oven'));
    await wait();
    await goBack();
    expect(frames()).toHaveLength(0);
  });

  it('steps off a game’s entry left behind by a reload', async () => {
    window.history.pushState({usr: {kidsGame: true}, key: 'left'}, '', '/arcade/kids');
    await openShelf();
    await settle();
    expect(window.history.state?.usr?.kidsGame).toBeUndefined();
    await goBack();
    expect(screen.getByText('Portal')).toBeInTheDocument();
  });
});

it('tells parents how long the hold really is', async () => {
  locked = true;
  await openShelf();
  fireEvent.pointerDown(document.querySelector('.kids-parent-hold'));
  await wait(1300);
  const seconds = Number(/Require holding Home for ([\d.]+)s/.exec(screen.getByText(/Require holding Home/).textContent)[1]);
  fireEvent.click(screen.getByLabelText('Close Parent Corner'));
  fireEvent.click(play('pizza-oven'));
  await wait();
  fireEvent.pointerDown(homeButton());
  await wait(seconds * 1000 - 50);
  expect(frames()).toHaveLength(1);
  await wait(100);
  expect(frames()).toHaveLength(0);
});

// Mulberry32: the same seed always taps the same things.
function random(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

it.each([1, 2, 3, 4, 5, 6])('survives a child tapping everything on a bad connection (seed %i)', async (seed) => {
  const roll = random(seed);
  const pick = (list) => list[Math.floor(roll() * list.length)];
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    locked = seed % 2 === 0;
    serve = (launch) => {
      const luck = roll();
      if (luck < 0.35) launch.answer();
      else if (luck < 0.6) launch.answer(busy());
      else if (luck < 0.8) setTimeout(() => launch.answer(), 100 + roll() * 6000);
    };
    await openShelf();
    const tap = (element) => { if (element) { fireEvent.pointerDown(element); fireEvent.click(element); fireEvent.pointerUp(element); } };
    for (let step = 0; step < 60; step += 1) {
      const action = pick(['game', 'game', 'game', 'home', 'again', 'back', 'wait']);
      if (action === 'game') for (let i = 0; i < 3; i += 1) tap(pick(games()));
      if (action === 'home') tap(homeButton());
      if (action === 'again') tap(again());
      if (action === 'back' && window.history.state?.usr?.kidsGame) await goBack();
      await wait(action === 'wait' ? roll() * 5000 : roll() * 200);
      await settle();
      expect(frames().length).toBeLessThanOrEqual(1);
      expect(window.location.pathname).toBe('/arcade/kids');
      // Whatever covers the shelf always has a way home.
      if (!games().length || waitingCover()) expect(homeButton()).toBeInTheDocument();
    }
    serve = (launch) => launch.answer();
    await wait(1300);
    if (waitingCover() && !frames().length) fireEvent.click(homeButton());
    else if (homeButton()) fireEvent.pointerDown(homeButton());
    await wait(1300);
    fireEvent.pointerUp(window);
    await wait(400);
    await settle();
    expect(homeButton()).toBeNull();
    fireEvent.click(play('game-3'));
    await wait();
    expect(frames().map((frame) => frame.title)).toEqual(['game-3 game']);
    expect(errors.mock.calls.filter(([text]) => !/not wrapped in act|Not implemented/.test(String(text)))).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});
