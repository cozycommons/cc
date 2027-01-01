import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {act, fireEvent, render, screen} from '@testing-library/react';
import React from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import GameLoading, {useGameLoading} from './GameLoading.jsx';

const ORIGIN = 'https://player.test';
const GAME = {id: 'bath-time', title: 'Bath Time', group: 'Kids', thumb_url: '/bath.png', loading: {says: ['Running the bath', 'Finding the mud', 'Blowing bubbles']}};
const LAUNCH = {id: 'one'};

let seen;
function Stage({launch = LAUNCH, onRetry}) {
  const frame = React.useRef(null);
  const [loading, loaded] = useGameLoading(launch, frame, ORIGIN);
  seen = loading;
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

  it('hands on what the game knew, scrubbed, and shows a child none of it', () => {
    const {container} = render(<Stage onRetry={() => {}} />);
    tell({
      type: 'cozy-game-failed', text: 'Part of the game did not arrive.', clock: 2, errorDetail: 'TypeError: no https://player.test/arcade/w/wl.abc.def/engine/love.js?t=1:2:3',
      stack: 'boot @ index.html:3:1', failedAsset: 'engine/love.wasm', breadcrumbs: ['+1.0s res-fail:engine/love.wasm'],
    });
    expect(seen.evidence).toMatchObject({
      error_detail: 'TypeError: no /arcade/w/<ticket>/engine/love.js:2:3', stack: 'boot @ index.html:3:1', failed_asset: 'engine/love.wasm', crumbs: [{said: 'res-fail:engine/love.wasm'}],
    });
    expect(container.textContent).not.toMatch(/TypeError|love|index\.html/);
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

  it('gives Pokémon a meadow to play in at once, and puts it away when the game fails', () => {
    const pokemon = {id: 'pokemon-gen1', title: 'Pokémon', thumb_url: '/pokemon.png'};
    const {rerender} = render(<GameLoading game={pokemon} loading={{stage: 'loading', at: 0.3, label: 'Finding tall grass'}} muted />);
    expect(screen.getByRole('region', {name: 'Play while you wait'})).toBeInTheDocument();
    expect(screen.getByRole('progressbar', {name: 'Loading Pokémon'})).toHaveAttribute('aria-valuenow', '30');
    expect(screen.getByText('Finding tall grass')).toBeInTheDocument();
    rerender(<GameLoading game={pokemon} loading={{stage: 'stuck', at: 0.3}} muted onRetry={() => {}} />);
    expect(screen.queryByRole('region', {name: 'Play while you wait'})).toBeNull();
    expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
  });

  it('never opens the meadow for a game that is not for children, unless its page asks', () => {
    const halo = {id: 'halo-ce', title: 'Halo', group: 'Xbox Games', thumb_url: '/halo.png'};
    const {rerender, container} = render(<GameLoading game={halo} loading={{stage: 'loading', at: 0.4}} />);
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('region', {name: 'Play while you wait'})).toBeNull();
    expect(container.querySelector('.cozy-load')).not.toHaveClass('has-room');
    expect(screen.getByRole('progressbar', {name: 'Loading Halo'})).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByRole('status')).toHaveTextContent('Still loading. The first time takes the longest.');
    rerender(<GameLoading game={halo} loading={{stage: 'loading', at: 0.4}} waitingRoom />);
    expect(screen.getByRole('region', {name: 'Play while you wait'})).toBeInTheDocument();
  });

  it('opens the meadow for a Kids game only after a short wait', () => {
    render(<GameLoading game={GAME} loading={{stage: 'loading', at: 0.4}} />);
    expect(screen.queryByRole('region', {name: 'Play while you wait'})).toBeNull();
    act(() => { vi.advanceTimersByTime(3600); });
    expect(screen.getByRole('region', {name: 'Play while you wait'})).toBeInTheDocument();
  });

  it('gives the waiting-room header pill room for 12–15 char titles like Giant Garden at 390px', () => {
    const css = readFileSync(join(process.cwd(), '../backend/arcade/game_web/cozy-load.css'), 'utf8');
    const narrow = css.match(/@container\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
    expect(narrow).toContain('calc(100cqw - 126px)');
    expect(narrow).toContain('.has-room .cozy-load-art { width: 44px;');
    expect(narrow).toContain('.has-room .cozy-load-head .cozy-load-title { padding-right: 30px; font-size: 14px; }');

    const giantGarden = {id: 'giant-garden', title: 'Giant Garden', group: 'Kids', thumb_url: '/garden.png'};
    const {container} = render(<GameLoading game={giantGarden} loading={{stage: 'loading', at: 0.45}} waitingRoom />);
    act(() => { vi.advanceTimersByTime(3600); });
    expect(container.querySelector('.cozy-load')).toHaveClass('has-room');
    expect(container.querySelector('.cozy-load-head .cozy-load-title')).toHaveTextContent('Giant Garden');
  });

  it('starts over for the next launch', () => {
    const {rerender} = render(<Stage />);
    tell({type: 'cozy-game-ready'});
    expect(bar()).toBeNull();
    rerender(<Stage launch={{id: 'two'}} />);
    expect(shown()).toBeLessThan(5);
  });
});

describe('the meadow to play in', () => {
  const [WIDE, HIGH] = [400, 800];
  let mountToy;
  let toys;
  let spoken;

  function open(options) {
    const root = document.body.appendChild(document.createElement('section'));
    root.getBoundingClientRect = () => ({x: 0, y: 0, left: 0, top: 0, width: WIDE, height: HIGH});
    toys.push(mountToy(root, options));
    return root;
  }
  const touch = (target, type, x, y) => target.dispatchEvent(Object.assign(new MouseEvent(type, {bubbles: true, clientX: x, clientY: y}), {pointerId: 1}));
  const tap = (root, x, y) => { touch(root, 'pointerdown', x, y); touch(root, 'pointerup', x, y); };
  const wait = (ms) => vi.advanceTimersByTime(ms);
  const word = (root) => root.querySelector('.ct-word.is-on .ct-hanzi')?.textContent;

  beforeEach(async () => {
    vi.resetModules();
    ({mountToy} = await import('../../../backend/arcade/game_web/cozy-toy.mjs'));
    vi.useFakeTimers();
    toys = [];
    spoken = [];
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(text) { this.text = text; } });
    vi.stubGlobal('speechSynthesis', {getVoices: () => [{lang: 'zh-CN'}, {lang: 'en-US'}], speak: ({text}) => text.trim() && spoken.push(text), cancel: vi.fn()});
  });
  afterEach(() => {
    toys.forEach((toy) => toy.destroy());
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('answers every touch, wherever it lands, day and night, and never scores or asks', () => {
    const root = open();
    const watch = new MutationObserver(() => {});
    watch.observe(root, {subtree: true, childList: true, attributes: true});
    for (let round = 0; round < 3; round += 1) {
      for (let y = 10; y < HIGH; y += 90) {
        for (let x = 10; x < WIDE; x += 95) {
          watch.takeRecords();
          tap(root, x, y);
          expect(watch.takeRecords().length, `a touch at ${x}, ${y}`).toBeGreaterThan(0);
          wait(400);
        }
      }
      if (!root.classList.contains('is-night')) touch(root, 'pointerdown', 292, 188);
    }
    expect(root.textContent).not.toMatch(/[★×?]|\+\s*\d|score|find|level/i);
    watch.disconnect();
  });

  it('brings up a friend where the finger is, and gives its name away', () => {
    const root = open();
    tap(root, 300, 600);
    const friends = [...root.querySelectorAll('.ct-pal.is-up')];
    expect(Math.abs(parseFloat(friends.at(-1).style.left) - 300)).toBeLessThan(80);
    wait(500);
    expect(word(root)).toMatch(/^(熊|青蛙|猪|鸭子|牛|猫|羊|狗)$/);
    expect(spoken).toEqual([word(root)]);
  });

  it('says one word at a time, and lets it finish', () => {
    const root = open();
    tap(root, 300, 600);
    wait(500);
    const first = word(root);
    tap(root, 80, 740);
    wait(300);
    expect(word(root)).toBe(first);
    expect(spoken).toHaveLength(1);
    wait(1400);
    expect(word(root)).not.toBe(first);
    expect(spoken).toHaveLength(2);
  });

  it('stays quiet when Cozy Kids is muted here or in the shelf', () => {
    const muted = open({muted: true});
    tap(muted, 300, 600);
    wait(800);
    expect(word(muted)).toBeTruthy();
    localStorage.setItem('cozy-kids-muted', '1');
    const quiet = open();
    tap(quiet, 300, 600);
    wait(800);
    expect(spoken).toEqual([]);
  });

  it('shows a Cantonese word without reading it out in Mandarin', () => {
    localStorage.setItem('peekaboo-lang', 'yue');
    const root = open();
    tap(root, 300, 600);
    wait(500);
    expect(root.querySelector('.ct-sounds').textContent).toMatch(/[a-z]+\d/);
    expect(spoken).toEqual([]);
  });

  it('matches the shared Kids lexicon for Cantonese bear, duck, and moon cards', () => {
    localStorage.setItem('peekaboo-lang', 'yue');
    const root = open();
    const tapPal = (kind) => {
      const el = root.querySelector(`.ct-pal.is-${kind}.is-up`);
      expect(el).not.toBeNull();
      tap(root, parseFloat(el.style.left), parseFloat(el.style.top) - 40);
    };

    // First friend up is bear.
    wait(250);
    tapPal('bear');
    wait(500);
    expect(word(root)).toBe('熊仔');
    expect(root.querySelector('.ct-sounds').textContent).toBe('hung4 zai2');

    // Bring up frog, pig, and duck, then tap duck once the word slot is free.
    for (const [x, y] of [[300, 650], [200, 720], [340, 720]]) {
      tap(root, x, y);
      wait(1600);
    }
    tapPal('duck');
    wait(500);
    expect(word(root)).toBe('鴨仔');
    expect(root.querySelector('.ct-sounds').textContent).toBe('aap3 zai2');

    // Tapping the sun turns it to night and shows the moon card.
    wait(1600);
    const sun = root.querySelector('.ct-sun');
    sun.getBoundingClientRect = () => ({x: 260, y: 60, left: 260, top: 60, width: 80, height: 80});
    tap(root, 300, 100);
    wait(600);
    expect(word(root)).toBe('月亮');
    expect(root.querySelector('.ct-sounds').textContent).toBe('jyut6 loeng6');
  });

  it('primes speech synthesis immediately on pointerdown for iOS Safari', () => {
    const speakSpy = vi.fn();
    vi.stubGlobal('speechSynthesis', {getVoices: () => [{lang: 'zh-CN'}], speak: speakSpy, cancel: vi.fn()});
    const root = open();
    touch(root, 'pointerdown', 300, 600);
    expect(speakSpy).toHaveBeenCalledWith(expect.objectContaining({text: ' ', volume: 0}));
  });

  it('changes the language only when the badge is held, so a small hand cannot', () => {
    const root = open();
    const badge = root.querySelector('.ct-lang');
    touch(badge, 'pointerdown', 380, 20);
    wait(300);
    touch(badge, 'pointerup', 380, 20);
    wait(2000);
    expect(badge).toHaveTextContent('中');
    for (const next of ['粵', 'EN', '中']) {
      touch(badge, 'pointerdown', 380, 20);
      wait(1300);
      touch(badge, 'pointerup', 380, 20);
      expect(badge).toHaveTextContent(next);
    }
    expect(localStorage.getItem('peekaboo-lang')).toBe('zh');
  });

  it('cancels a language badge hold on >40px drag, visibilitychange, and blur, and ignores secondary pointers', () => {
    const root = open();
    const badge = root.querySelector('.ct-lang');

    // Non-primary pointer cannot start a hold.
    badge.dispatchEvent(Object.assign(new MouseEvent('pointerdown', {bubbles: true, clientX: 380, clientY: 20}), {pointerId: 2, isPrimary: false}));
    expect(badge).not.toHaveClass('is-holding');

    // Dragging beyond 40px from the press point cancels the hold.
    touch(badge, 'pointerdown', 380, 20);
    expect(badge).toHaveClass('is-holding');
    touch(root, 'pointermove', 350, 20);
    expect(badge).toHaveClass('is-holding');
    touch(root, 'pointermove', 330, 20);
    expect(badge).not.toHaveClass('is-holding');
    wait(1500);
    expect(badge).toHaveTextContent('中');

    // visibilitychange cancels an active hold.
    touch(badge, 'pointerdown', 380, 20);
    expect(badge).toHaveClass('is-holding');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(badge).not.toHaveClass('is-holding');
    wait(1500);
    expect(badge).toHaveTextContent('中');

    // window blur cancels an active hold.
    touch(badge, 'pointerdown', 380, 20);
    expect(badge).toHaveClass('is-holding');
    window.dispatchEvent(new Event('blur'));
    expect(badge).not.toHaveClass('is-holding');
    wait(1500);
    expect(badge).toHaveTextContent('中');
  });

  it('plays by itself when nobody touches it, silently, through a dance and into a new meadow', () => {
    const root = open();
    const danced = () => root.classList.contains('is-party');
    for (let i = 0; i < 120 && !danced(); i += 1) wait(1000);
    expect(danced()).toBe(true);
    wait(9000);
    expect(root.dataset.place).not.toBe('0');
    expect(root.querySelector('.ct-pal.is-up')).not.toBeNull();
    expect(spoken).toEqual([]);
  });

  it('carries on where it was when one loading screen hands over to the next', () => {
    const root = open();
    tap(root, 300, 600);
    wait(1500);
    const kinds = (each) => [...each.querySelectorAll('.ct-pal.is-up')].map((el) => el.className.match(/is-(?!up)\w+/)[0]);
    const before = kinds(root);
    toys.pop().destroy();
    expect(root.childElementCount).toBe(0);
    expect(kinds(open())).toEqual(before);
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

  it('reports mid-play crashes after ready via cozyLoad.fail, uncaught game errors, and unrestored WebGL context loss', async () => {
    open({files: {'game.js': 10}});
    window.cozyLoad.ready();
    await vi.advanceTimersByTimeAsync(1000);
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-ready'});

    // Uncaught error in a game script after ready still reports cozy-game-failed
    window.dispatchEvent(new ErrorEvent('error', {filename: `${location.origin}/v/game.js`, message: 'Boom'}));
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-failed', scriptMissing: false, midPlay: true});

    // Explicit cozyLoad.fail() after ready also reports cozy-game-failed
    open({files: {'game.js': 10}});
    window.cozyLoad.ready();
    window.cozyLoad.fail('Engine aborted.');
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-failed', midPlay: true, text: 'Engine aborted.'});

    // WebGL context loss that restores within 3s does not fail, while permanent loss does
    open({files: {'game.js': 10}});
    window.cozyLoad.ready();
    const canvas = document.body.appendChild(document.createElement('canvas'));
    canvas.dispatchEvent(new Event('webglcontextlost'));
    await vi.advanceTimersByTimeAsync(1500);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-ready'});

    canvas.dispatchEvent(new Event('webglcontextlost'));
    await vi.advanceTimersByTimeAsync(3100);
    expect(told.at(-1)).toMatchObject({type: 'cozy-game-failed', midPlay: true, text: expect.stringContaining('Graphics stopped')});
  });

  describe('with a meadow to play in', () => {
    const played = {destroy: vi.fn()};
    const mount = vi.fn(() => played);

    function openRoom(room, load = () => Promise.resolve({mountToy: mount}), toy = room ? 'now' : 'meadow') {
      document.body.innerHTML = `<div id="cozy-load"><template><div class="cozy-load${room ? ' has-room' : ''}"><div class="cozy-load-head"><div class="cozy-load-bar"></div>`
        + '<p class="cozy-load-step"><span></span><b></b></p><p class="cozy-load-more"></p><button class="cozy-load-again" hidden></button></div></div></template></div>';
      const tag = document.createElement('script');
      Object.assign(tag.dataset, {game: 'pokemon-gen1', files: '{}', says: '["Finding tall grass"]', root: '/v/', ...(toy && {toy})});
      vi.spyOn(document, 'currentScript', 'get').mockReturnValue(tag);
      new Function('load', script.replace('await import(', 'await load('))(load);
      return document.getElementById('cozy-load').shadowRoot.querySelector('.cozy-load');
    }
    beforeEach(() => {
      vi.clearAllMocks();
      mount.mockImplementation(() => played);
      vi.unstubAllGlobals();
    });

    it('opens it at once for Pokémon, and puts it away when the load fails', async () => {
      const cover = openRoom(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(mount).toHaveBeenCalledExactlyOnceWith(cover.querySelector('.cozy-toy'));
      window.cozyLoad.fail('Part of the game did not arrive.');
      expect(played.destroy).toHaveBeenCalledOnce();
      expect(cover.querySelector('.cozy-toy')).toBeNull();
      expect(cover).toHaveClass('is-failed');
      expect(cover).not.toHaveClass('has-room');
      expect(cover.querySelector('button').hidden).toBe(false);
    });

    it('never asks for it in a game that is not for children', async () => {
      const load = vi.fn(() => Promise.resolve({mountToy: mount}));
      const cover = openRoom(false, load, null);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(load).not.toHaveBeenCalled();
      expect(cover).not.toHaveClass('has-room');
      expect(cover.querySelector('.cozy-load-more').textContent).toBe('Still loading. The first time takes the longest.');
    });

    it('opens it for a Kids game after a short wait, and leaves with the screen', async () => {
      const cover = openRoom(false);
      await vi.advanceTimersByTimeAsync(3000);
      expect(mount).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(cover).toHaveClass('has-room');
      window.cozyLoad.ready();
      await vi.advanceTimersByTimeAsync(1000);
      expect(played.destroy).toHaveBeenCalledOnce();
      expect(document.getElementById('cozy-load')).toBeNull();
    });

    it('keeps the plain screen inside a launcher, which shows its own, and when the toy does not arrive', async () => {
      const lost = openRoom(true, () => Promise.reject(new Error('offline')));
      await vi.advanceTimersByTimeAsync(50);
      expect(lost).not.toHaveClass('has-room');
      vi.stubGlobal('parent', {postMessage: () => {}});
      const framed = openRoom(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(framed).not.toHaveClass('has-room');
      expect(mount).not.toHaveBeenCalled();
    });
  });
});
