import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {act, fireEvent, render, screen} from '@testing-library/react';
import React from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import GameLoading, {useGameLoading} from './GameLoading.jsx';

const ORIGIN = 'https://player.test';
const GAME = {id: 'bath-time', title: 'Bath Time', thumb_url: '/bath.png', loading: {says: ['Running the bath', 'Finding the mud', 'Blowing bubbles']}};
const LAUNCH = {id: 'one'};

function Stage({launch = LAUNCH, onRetry}) {
  const frame = React.useRef(null);
  const [loading, loaded] = useGameLoading(launch, frame, ORIGIN);
  return <>
    <iframe ref={frame} title="game" onLoad={loaded} />
    {!['ready', 'unsure'].includes(loading.stage) && <GameLoading game={GAME} loading={loading} onRetry={onRetry} />}
  </>;
}

const bar = () => screen.queryByRole('progressbar', {name: 'Loading Bath Time'});
const shown = () => Number(bar().getAttribute('aria-valuenow'));
const tell = (data, origin = ORIGIN) => act(() => {
  window.dispatchEvent(new MessageEvent('message', {origin, source: screen.getByTitle('game').contentWindow, data}));
});

describe('the loading screen of a game', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('draws the game when its picture does not come', () => {
    const {container} = render(<GameLoading game={GAME} art={<i data-testid="drawn" />} />);
    expect(screen.queryAllByTestId('drawn')).toHaveLength(0);
    fireEvent.error(container.querySelector('.cozy-load-lit'));
    expect(screen.getAllByTestId('drawn')).toHaveLength(2);
  });

  it('shows the picture, the name and how far along the game is', () => {
    const {container} = render(<Stage />);
    expect(screen.getByText('Bath Time')).toBeInTheDocument();
    expect(container.querySelector('.cozy-load-lit').getAttribute('src')).toContain('/bath.png');
    expect(screen.getByText('Running the bath')).toBeInTheDocument();
    tell({type: 'cozy-game-progress', at: 0.5});
    expect(shown()).toBe(50);
    expect(screen.getByText('Finding the mud')).toBeInTheDocument();
    tell({type: 'cozy-game-progress', at: 0.9, label: 'Getting the 3D world'});
    expect(screen.getByText('Getting the 3D world')).toBeInTheDocument();
    tell({type: 'cozy-game-progress', at: 1});
    expect(shown()).toBe(99);
    tell({type: 'cozy-game-ready'});
    expect(bar()).toBeNull();
  });

  it('never goes back, and never listens to another page', () => {
    render(<Stage />);
    tell({type: 'cozy-game-progress', at: 0.6});
    tell({type: 'cozy-game-progress', at: 0.2});
    expect(shown()).toBe(60);
    tell({type: 'cozy-game-progress', at: 0.9}, 'https://other.test');
    tell({type: 'cozy-game-ready'}, 'https://other.test');
    expect(shown()).toBe(60);
  });

  it('says what went wrong and offers another go', () => {
    const onRetry = vi.fn();
    render(<Stage onRetry={onRetry} />);
    expect(screen.queryByRole('button')).toBeNull();
    tell({type: 'cozy-game-failed', text: 'Part of the game did not arrive.'});
    expect(screen.getByRole('status')).toHaveTextContent('Part of the game did not arrive.');
    fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('offers another go when a game goes quiet, and stays up while it moves', () => {
    render(<Stage onRetry={() => {}} />);
    for (let at = 0.1; at < 0.6; at += 0.1) {
      tell({type: 'cozy-game-progress', at});
      act(() => { vi.advanceTimersByTime(30000); });
      expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
    }
    act(() => { vi.advanceTimersByTime(20000); });
    expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
    expect(bar()).toBeInTheDocument();
  });

  it('keeps the game open when first paint and the blank deadline arrive together', () => {
    render(<Stage />);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: ORIGIN, source: screen.getByTitle('game').contentWindow, data: {type: 'cozy-game-painted'},
      }));
      vi.advanceTimersByTime(20000);
    });
    expect(bar()).toBeNull();
  });

  it('keeps a reported game failure visible if a queued paint arrives late', () => {
    render(<Stage onRetry={() => {}} />);
    tell({type: 'cozy-game-failed', text: 'Could not start.'});
    tell({type: 'cozy-game-painted'});
    expect(screen.getByRole('status')).toHaveTextContent('Could not start.');
  });

  it('shows the Chinese/English language waiting room for Pokémon, scores matches, switches languages, and hides on failure', () => {
    const pokemon = {id: 'pokemon-gen1', title: 'Pokémon', thumb_url: '/pokemon.png'};
    const {rerender} = render(<GameLoading game={pokemon} loading={{stage: 'loading', at: 0.3, label: 'Setting up FireRed'}} muted />);
    expect(screen.getByRole('region', {name: 'Language waiting room'})).toBeInTheDocument();
    expect(screen.getByText('★ 0')).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Speak 太阳'})).toBeInTheDocument();

    // Tapping a non-target card teaches its word without failing
    fireEvent.click(screen.getByRole('button', {name: '花 (Flower)'}));
    expect(screen.getByText('★ 0')).toBeInTheDocument();
    expect(screen.getByText(/花 · huā · Flower/)).toBeInTheDocument();

    // Tapping the matching target scores and advances to the next round
    fireEvent.click(screen.getByRole('button', {name: '太阳 (Sun)'}));
    expect(screen.getByText('★ 1')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1100); });
    expect(screen.getByRole('button', {name: 'Speak 树'})).toBeInTheDocument();

    // Switching language cycles Mandarin -> Cantonese -> English
    fireEvent.click(screen.getByRole('button', {name: 'Switch language'}));
    expect(screen.getByRole('button', {name: 'Switch language'})).toHaveTextContent('粵');
    fireEvent.click(screen.getByRole('button', {name: 'Switch language'}));
    expect(screen.getByRole('button', {name: 'Switch language'})).toHaveTextContent('EN');

    // Waiting room hides on failure so the retry screen stays clean
    rerender(<GameLoading game={pokemon} loading={{stage: 'stuck', at: 0.3}} muted onRetry={() => {}} />);
    expect(screen.queryByRole('region', {name: 'Language waiting room'})).toBeNull();
  });

  it('keeps the waiting room off initially for non-Pokémon games until a load is slow', () => {
    render(<GameLoading game={GAME} loading={{stage: 'loading', at: 0.4}} />);
    expect(screen.queryByRole('region', {name: 'Language waiting room'})).toBeNull();
    act(() => { vi.advanceTimersByTime(9500); });
    expect(screen.getByRole('region', {name: 'Language waiting room'})).toBeInTheDocument();
  });

  it('starts over for the next launch', () => {
    const {rerender} = render(<Stage />);
    tell({type: 'cozy-game-ready'});
    expect(bar()).toBeNull();
    rerender(<Stage launch={{id: 'two'}} />);
    expect(shown()).toBeLessThan(5);
  });
});

describe('cozy-load.js in a game page', () => {
  const script = readFileSync(join(process.cwd(), '../backend/arcade/game_web/cozy-load.js'), 'utf8');
  let told;
  let gone;

  function open({files = {}, says = ['One', 'Two', 'Three']} = {}) {
    document.body.innerHTML = '<div id="cozy-load"><template><div class="cozy-load"><div class="cozy-load-bar"></div>'
      + '<p class="cozy-load-step"><span></span><b></b></p><p class="cozy-load-more"></p><button class="cozy-load-again" hidden></button></div></template></div>';
    const tag = document.createElement('script');
    Object.assign(tag.dataset, {game: 'bath-time', files: JSON.stringify(files), says: JSON.stringify(says), root: '/v/'});
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(tag);
    new Function(script)();
    return document.getElementById('cozy-load').shadowRoot;
  }

  const at = () => told.filter(({type}) => type === 'cozy-game-progress').map((message) => message.at);
  const wait = (ms) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    told = [];
    gone = new AbortController();
    const listen = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, fn, options) => listen(type, fn, {capture: options === true, signal: gone.signal}));
    vi.stubGlobal('parent', {postMessage: (message) => told.push(message)});
  });
  afterEach(() => {
    gone.abort();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
  });

  it('finishes by itself once a simple game has drawn', () => {
    open();
    wait(500);
    expect(told.some(({type}) => type === 'cozy-game-ready')).toBe(false);
    window.dispatchEvent(new Event('load'));
    return vi.advanceTimersByTimeAsync(1500).then(() => {
      expect(told.at(-1).type).toBe('cozy-game-ready');
      expect(document.getElementById('cozy-load')).toBeNull();
    });
  });

  it('waits for a game that has its own steps, only ever moving forward', async () => {
    const shadow = open();
    window.cozyLoad.plan({engine: 4, world: 5});
    window.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(5000);
    for (const [name, value] of [['engine', 0.5], ['engine', 0.1], ['world', 0], ['world', 0.7], ['engine', 0.2], ['world', 0.3]]) {
      window.cozyLoad.step(name, value, name === 'world' ? 'Building the world' : '');
      wait(400);
    }
    expect(at()).toEqual([...at()].sort((a, b) => a - b));
    expect(at().at(-1)).toBeGreaterThan(0.8);
    expect(at().at(-1)).toBeLessThan(0.99);
    expect(shadow.querySelector('span').textContent).toBe('Building the world');
    expect(told.some(({type}) => type === 'cozy-game-ready')).toBe(false);
    window.cozyLoad.ready();
    expect(told.at(-1).type).toBe('cozy-game-ready');
  });

  it('keeps the bar alive during a long step, then offers another go', () => {
    const shadow = open();
    window.cozyLoad.plan({engine: 9});
    window.cozyLoad.step('engine', 0.2);
    const before = at().at(-1);
    wait(5000);
    expect(at().at(-1)).toBeGreaterThan(before);
    expect(shadow.querySelector('button').hidden).toBe(true);
    wait(31000);
    expect(shadow.querySelector('button').hidden).toBe(false);
    window.cozyLoad.step('engine', 0.9);
    expect(shadow.querySelector('button').hidden).toBe(true);
  });

  it('comes back for a second load in the same page, and carries on after the game reloads itself', async () => {
    open();
    window.cozyLoad.plan({engine: 1});
    window.cozyLoad.ready();
    await vi.advanceTimersByTimeAsync(1000);
    expect(document.getElementById('cozy-load')).toBeNull();
    window.cozyLoad.again({engine: 1, setup: 1}, 'First time only.');
    const {shadowRoot} = document.getElementById('cozy-load');
    expect(shadowRoot.querySelector('.cozy-load-more').textContent).toBe('First time only.');
    window.cozyLoad.step('setup', 0.6);
    wait(3000);
    const before = at().at(-1);
    window.dispatchEvent(new Event('pagehide'));
    gone.abort();
    gone = new AbortController();
    told = [];
    open();
    expect(at()[0]).toBeCloseTo(before, 5);
  });

  it('moves a step it cannot count by how long that step took last time', () => {
    open();
    window.cozyLoad.plan({start: 9});
    window.cozyLoad.step('start');
    wait(2000);
    window.cozyLoad.ready();
    expect(JSON.parse(localStorage.getItem('cozy-load-took-bath-time')).start).toBeCloseTo(2000, -2);
    told = [];
    open();
    window.cozyLoad.plan({start: 9});
    window.cozyLoad.step('start');
    wait(1000);
    const half = at().at(-1);
    expect(half).toBeGreaterThan(0.35);
    wait(900);
    expect(at().at(-1)).toBeGreaterThan(half + 0.1);
    expect(at().at(-1)).toBeLessThan(0.95);
  });

  it('never uncovers a game whose code did not arrive', async () => {
    const shadow = open({files: {'game.js': 10}});
    const lost = document.body.appendChild(document.createElement('script'));
    lost.setAttribute('src', '/v/game.js');
    lost.dispatchEvent(new Event('error'));
    window.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-failed', scriptMissing: true, text: expect.stringContaining('did not arrive')});
    expect(told.some((event) => event.failed)).toBe(false);
    expect(shadow.querySelector('button').hidden).toBe(false);
    expect(document.getElementById('cozy-load')).not.toBeNull();
  });

  it('opens a game when only a helper of the page did not arrive', async () => {
    open({files: {'game.js': 10}});
    const helper = document.body.appendChild(document.createElement('script'));
    helper.setAttribute('src', '/arcade/w/ticket/cozy-perf-auto.mjs');
    helper.dispatchEvent(new Event('error'));
    window.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-ready'});
  });

  it('wires the interactive Chinese/English waiting room in standalone web bundles', () => {
    document.body.innerHTML = '<div id="cozy-load"><template><div class="cozy-load has-room">'
      + '<div class="cozy-load-pops"></div><div class="cozy-load-bar"></div>'
      + '<p class="cozy-load-step"><span></span><b></b></p><p class="cozy-load-more"></p>'
      + '<section class="cozy-room"><div class="cozy-room-head">'
      + '<button type="button" class="cozy-room-target"><span class="cozy-room-ask"></span><strong class="cozy-room-hanzi"></strong><span class="cozy-room-pinyin"></span><span class="cozy-room-en"></span></button>'
      + '<div class="cozy-room-controls"><button type="button" class="cozy-room-lang">中</button><span class="cozy-room-score">★ 0</span></div></div>'
      + '<div class="cozy-room-grid"></div><p class="cozy-room-say"></p></section>'
      + '<button class="cozy-load-again" hidden></button></div></template></div>';
    const tag = document.createElement('script');
    Object.assign(tag.dataset, {game: 'pokemon-gen1', files: '{}', says: '["Finding tall grass"]', root: '/v/'});
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(tag);
    new Function(script)();
    const shadow = document.getElementById('cozy-load').shadowRoot;
    const cards = shadow.querySelectorAll('.cozy-room-card');
    expect(cards).toHaveLength(4);
    expect(shadow.querySelector('.cozy-room-hanzi').textContent).toBe('太阳');
    cards[0].click();
    expect(shadow.querySelector('.cozy-room-score').textContent).toBe('★ 1');
    expect(shadow.querySelector('.cozy-room-say').textContent).toContain('太阳');
  });
});
