import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followZombies, holdGame, openScore, pauseWhenAway, readZombies } from '../../../backend/arcade/bo1_web/zombies.mjs';
import { createAfterMatch } from '../../../backend/arcade/game_web/cozy-after-match.mjs';
import { createMatches } from '../../../backend/arcade/game_web/cozy-match.mjs';

const BASE = 0x83100000;
const PAUSE = 0x83600000;
const DVAR = 0x83700000;
const CLIENT = 0x83710000;
const SNAPSHOT = 0x83720000;
const settled = () => new Promise((done) => { setTimeout(done, 0); });

function fakeMemory() {
  const bytes = new Uint8Array(8 << 20);
  const view = new DataView(bytes.buffer);
  const whole = (address, value) => view.setUint32(address - BASE, value);
  const text = (address, value) => bytes.set([...value, '\0'].map((c) => c.charCodeAt(0)), address - BASE);
  let strings = 0;
  const named = (index, value) => {
    strings += 1;
    whole(0x8361b844 + 4 * index, 0x4000 + 64 * strings);
    text(0x8361e978 + 0x4000 + 64 * strings, value);
  };
  [1, 2, 3, 4, 5].forEach((mark) => named(2572 + mark, `hud_chalk_${mark}`));
  named(2572 + 9, 'hud_grenadeicon');
  named(487 + 3, 'ZOMBIE_GAME_OVER');
  named(487 + 5, 'ZOMBIE_SURVIVED_NOMANS\x152:10');
  named(487 + 6, 'ZOMBIETRON_GAMEOVER');
  named(487 + 7, 'ZOMBIETRON_SURVIVED_ROUNDS\x159');
  whole(0x83632df0, 10);
  whole(0x831544d8, PAUSE);
  whole(0x835a7464, DVAR);
  whole(DVAR + 24, DVAR + 256);
  whole(0x836dbaac, CLIENT);
  whole(CLIENT + 52, SNAPSHOT);

  const draw = (elements) => {
    bytes.fill(0, SNAPSHOT + 2968 - BASE, SNAPSHOT + 2968 + 31 * 120 - BASE);
    elements.forEach(({ type, value = 0, text: index = 0, corner = 0x8a, material = 0 }, slot) => {
      const element = SNAPSHOT + 2968 + 120 * slot - BASE;
      view.setFloat32(element + 60, value);
      view.setInt16(element + 96, index);
      bytes.set([type, 0, 0, corner, material], element + 110);
    });
  };
  const chalk = (round) => {
    if (round > 10) return [{ type: 2, value: round }];
    return round > 5 ? [{ type: 4, material: 5 }, { type: 4, material: round - 5 }] : [{ type: 4, material: round }, { type: 1, text: 2 }];
  };
  const game = {
    show({ map = 'zombie_theater', me = 0, watching = me, time = 1000, round = 0, over = null, totals = false, restart = 0, hud = null, seats = [] }) {
      text(DVAR + 256, map);
      whole(CLIENT, me);
      whole(SNAPSHOT, restart);
      whole(SNAPSHOT + 8, time);
      whole(SNAPSHOT + 16, totals ? 5 : 0);
      bytes[SNAPSHOT + 316 - BASE] = watching;
      whole(SNAPSHOT + 6692, seats.length);
      seats.forEach(({ id = 0, name = 'Dempsey', points = 0, kills = 0, downs = 0, revives = 0, headshots = 0 }, index) => {
        const seat = SNAPSHOT + 0x43e38 + 208 * index;
        [[0, id], [164, points], [168, kills], [192, downs], [196, revives], [200, headshots]].forEach(([field, value]) => whole(seat + field, value));
        text(seat + 80, name);
      });
      if (over) named(487 + 4, over === 1 ? 'ZOMBIE_SURVIVED_ROUND' : `ZOMBIE_SURVIVED_ROUNDS\x15${over}`);
      draw(hud || (over ? [{ type: 1, text: 3, corner: 0x77 }, { type: 1, text: 4, corner: 0x77 }] : round ? chalk(round) : []));
    },
    disconnect: () => whole(0x83632df0, 0),
    connect: () => whole(0x83632df0, 10),
    paused: () => view.getInt32(PAUSE + 24 - BASE),
    unready: () => whole(0x831544d8, 0),
    bytes,
    engine: { _rex_bo1_guest_ptr: (address) => address - BASE },
    read: () => readZombies(game.engine, () => bytes),
  };
  return game;
}

describe('Black Ops Zombies numbers', () => {
  it('reads every seat and marks your own', () => {
    const game = fakeMemory();
    game.show({ me: 1, round: 3, time: 90000, seats: [
      { points: 660, kills: 2, headshots: 1, downs: 1 }, { id: 1, name: 'Nikolai', points: 1200, kills: 9, headshots: 4, revives: 2 },
    ] });
    expect(game.read()).toEqual({ map: 'zombie_theater', restart: 0, time: 90000, round: 3, over: false, totals: false, watching: false, seats: [
      { id: 0, me: false, name: 'Dempsey', points: 660, kills: 2, headshots: 1, downs: 1, revives: 0 },
      { id: 1, me: true, name: 'Nikolai', points: 1200, kills: 9, headshots: 4, downs: 0, revives: 2 },
    ] });
  });

  it('reads the round from the chalk marks, then from the number, then from the game over text', () => {
    const game = fakeMemory();
    for (const round of [1, 2, 5, 6, 7, 10, 11, 24, 255]) {
      game.show({ round });
      expect(game.read()).toMatchObject({ round, over: false });
    }
    game.show({ hud: [{ type: 4, material: 1 }, { type: 4, material: 1 }] });
    expect(game.read().round).toBe(1);
    game.show({ hud: [{ type: 2, value: 500, corner: 0xaa }, { type: 4, material: 9 }] });
    expect(game.read().round).toBe(0);
    game.show({ over: 1 });
    expect(game.read()).toMatchObject({ round: 1, over: true, totals: false });
    game.show({ over: 24, totals: true });
    expect(game.read()).toMatchObject({ round: 24, over: true, totals: true });
  });

  it('reads nothing in the menus, while loading or from an older copy of the game', () => {
    const game = fakeMemory();
    game.show({ map: 'frontend' });
    expect(game.read()).toBeNull();
    game.show({ round: 2 });
    game.disconnect();
    expect(game.read()).toBeNull();
    expect(readZombies({}, () => new Uint8Array(8))).toBeNull();
    expect(readZombies({ _rex_bo1_guest_ptr: () => 0 }, () => undefined)).toBeNull();
  });

  it('holds and frees the game through its own pause setting, once that exists', () => {
    const game = fakeMemory();
    holdGame(game.engine, true, () => game.bytes);
    expect(game.paused()).toBe(1);
    holdGame(game.engine, false, () => game.bytes);
    expect(game.paused()).toBe(0);
    game.unready();
    const before = game.bytes.slice();
    holdGame(game.engine, true, () => game.bytes);
    holdGame({}, true, () => game.bytes);
    expect(game.bytes.every((byte, i) => byte === before[i])).toBe(true);
  });

  describe('for a player alone', () => {
    const start = ({ taken = null, pauses = true } = {}) => {
      const memory = fakeMemory();
      const doc = Object.assign(new EventTarget(), { pointerLockElement: taken, hidden: false });
      const state = { menus: 0, client: 10, busy: false, shown: false };
      const canvas = {};
      const game = { ...memory.engine, canvas, _rex_bo1_in_menus: () => state.menus, _rex_bo1_client_state: () => state.client };
      const away = pauseWhenAway({ game, doc, pauses, heap: () => memory.bytes, busy: () => state.busy, show: (on) => { state.shown = on; } });
      const mouse = (taken) => { doc.pointerLockElement = taken ? {} : null; doc.dispatchEvent(new Event('pointerlockchange')); };
      const seen = () => [memory.paused(), state.shown];
      return { memory, doc, state, game, away, mouse, seen, click: (target = canvas) => doc.dispatchEvent(Object.defineProperty(new Event('mousedown'), 'target', { value: target })) };
    };

    it('waits when Esc frees the mouse and goes on when the game has it again', () => {
      const { mouse, seen, click } = start();
      mouse(true);
      expect(seen()).toEqual([0, false]);
      mouse(false);
      expect(seen()).toEqual([1, true]);
      click();
      expect(seen()).toEqual([1, true]);
      mouse(true);
      expect(seen()).toEqual([0, false]);
    });

    it('shows the menu over a game with others without pausing it', async () => {
      const { doc, game, mouse, seen, away, state } = start({ pauses: false });
      mouse(true);
      mouse(false);
      expect(seen()).toEqual([0, true]);
      away.check();
      expect(seen()).toEqual([0, true]);
      game.canvas.requestPointerLock = vi.fn(async () => mouse(true));
      await away.resume();
      expect(seen()).toEqual([0, false]);

      doc.hidden = true;
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(seen()).toEqual([0, false]);
      mouse(false);
      state.client = 0;
      away.check();
      expect(seen()).toEqual([0, false]);
      Object.assign(state, { client: 10, busy: true });
      mouse(false);
      expect(seen()).toEqual([0, false]);
    });

    it('shows that menu in Multiplayer, whose build does not say when its menus are up', () => {
      const { game, mouse, seen } = start({ pauses: false });
      delete game._rex_bo1_in_menus;
      mouse(true);
      mouse(false);
      expect(seen()).toEqual([0, true]);
    });

    it('takes the mouse from the Resume button, and goes on only once the game has it', async () => {
      const { game, mouse, seen, away } = start();
      game.canvas.focus = vi.fn();
      game.canvas.requestPointerLock = vi.fn(async () => { throw new DOMException('too soon after Esc', 'SecurityError'); });
      mouse(true);
      mouse(false);
      await away.resume();
      expect(seen()).toEqual([1, true]);
      expect(game.canvas.requestPointerLock).toHaveBeenCalledTimes(1);
      game.canvas.requestPointerLock = vi.fn(async (options) => {
        if (options) throw new DOMException('no raw mouse here', 'NotSupportedError');
        mouse(true);
      });
      await away.resume();
      expect(seen()).toEqual([0, false]);
      expect(game.canvas.focus).toHaveBeenCalledTimes(2);
    });

    it('goes on from the Resume button without the mouse when the game does not take it', async () => {
      const { doc, game, seen, away } = start();
      game.canvas.requestPointerLock = vi.fn();
      doc.hidden = true;
      away.check();
      await away.resume();
      expect(seen()).toEqual([0, false]);
      expect(game.canvas.requestPointerLock).not.toHaveBeenCalled();
    });

    it('waits in a hidden tab, and a controller or a click brings it back', () => {
      const { doc, away, seen, click } = start();
      doc.hidden = true;
      away.check();
      expect(seen()).toEqual([1, true]);
      doc.hidden = false;
      away.back();
      expect(seen()).toEqual([0, false]);
      doc.hidden = true;
      away.check();
      click();
      expect(seen()).toEqual([0, false]);
    });

    it('waits at once when the tab is hidden, and stays so when it is shown again', () => {
      const { doc, seen } = start();
      doc.hidden = true;
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(seen()).toEqual([1, true]);
      doc.hidden = false;
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(seen()).toEqual([1, true]);
    });

    it('goes on with a click when the game still has the mouse after a hidden tab', () => {
      const { doc, mouse, seen, click } = start();
      mouse(true);
      doc.hidden = true;
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(seen()).toEqual([1, true]);
      doc.hidden = false;
      click();
      expect(seen()).toEqual([0, false]);
    });

    it('stays waiting while the player uses a button or the settings', () => {
      const { doc, away, seen, click } = start();
      doc.hidden = true;
      away.check();
      click({});
      expect(seen()).toEqual([1, true]);
    });

    it('knows the game took the mouse while it was loading', () => {
      const { mouse, seen, click } = start({ taken: {} });
      mouse(false);
      click();
      expect(seen()).toEqual([1, true]);
    });

    it('says nothing in an older copy of the game that cannot wait', () => {
      const { memory, mouse, seen } = start();
      memory.unready();
      mouse(false);
      expect(seen()[1]).toBe(false);
    });

    it('keeps the pause when the game lifts it', () => {
      const { memory, away, mouse, seen } = start();
      mouse(false);
      holdGame(memory.engine, false, () => memory.bytes);
      away.check();
      expect(seen()).toEqual([1, true]);
    });

    it('leaves the menus, the results and the pause menu of the game alone', () => {
      const { memory, state, away, mouse, seen } = start();
      for (const change of [{ menus: 1 }, { client: 7 }, { busy: true }]) {
        Object.assign(state, { menus: 0, client: 10, busy: false }, change);
        mouse(false);
        expect(seen()).toEqual([0, false]);
      }
      Object.assign(state, { menus: 0, client: 10, busy: false });
      holdGame(memory.engine, true, () => memory.bytes);
      mouse(false);
      expect(seen()).toEqual([1, false]);
      mouse(true);
      expect(seen()).toEqual([1, false]);
      holdGame(memory.engine, false, () => memory.bytes);
      mouse(false);
      state.busy = true;
      away.check();
      expect(seen()).toEqual([1, false]);
    });
  });

  it('counts seats in Dead Ops Arcade without the fields that mean something else there', () => {
    const game = fakeMemory();
    game.show({ map: 'zombietron', seats: [{ points: 900, kills: 12, downs: 3, revives: 2, headshots: 7 }] });
    expect(game.read().seats).toEqual([{ id: 0, me: true, name: 'Dempsey', points: 900, kills: 12 }]);
  });
});

function follow({ best = null, waitingFor = '', signedIn = true, resumedAt } = {}) {
  const game = fakeMemory();
  const saves = [];
  const panel = { seen: [], show: (facts, view) => panel.seen.push(['show', view]), open: (how) => panel.seen.push(['open', how]), close: () => panel.seen.push(['close']) };
  const matches = {
    signedIn,
    flush: vi.fn(async () => {}),
    history: async () => {
      if (best === null) throw new Error('offline');
      return { best_by_map: best ? [{ map: 'zombie_theater', extras: { round: best } }] : [] };
    },
    start: (about) => {
      const save = { about, sent: [] };
      saves.push(save);
      const send = (how) => async (facts) => { save.sent.push([how, facts]); return { match: {}, rank: { level: 2 } }; };
      return { update: send('update'), end: send('end') };
    },
  };
  const score = followZombies({ read: game.read, matches, panel, room: 'zm-abc123', waitingFor, resumedAt });
  const see = (state, times = 2) => { game.show(state); for (let i = 0; i < times; i += 1) score.check(); };
  return { game, saves, panel, score, see, matches };
}
const shellCode = (from, to) => {
  const shell = readFileSync(resolve(process.cwd(), '../backend/arcade/bo1_web/cozy_bo1_shell.html'), 'utf8');
  return shell.slice(shell.indexOf(from), shell.indexOf(to));
};
const last = (panel) => panel.seen.filter(([what]) => what === 'show').at(-1)[1];

describe('A crashed game', () => {
  const open = (kept = {}, { autostart = '1', started = true, at = 1_000_000 } = {}) => {
    const shell = readFileSync(resolve(process.cwd(), '../backend/arcade/bo1_web/cozy_bo1_shell.html'), 'utf8');
    document.body.replaceChildren(...new DOMParser().parseFromString(shell, 'text/html').querySelectorAll('#stage, #stopped'));
    const listeners = {};
    const page = {
      location: { pathname: '/arcade/bo1/web/', search: '?room=zm-abc123', reload: vi.fn(), assign: vi.fn() },
      addEventListener: (what, listener) => { listeners[what] = listener; },
    };
    const history = { replaceState: vi.fn() };
    const storage = { getItem: (key) => kept[key] ?? null, setItem: (key, value) => { kept[key] = value; } };
    const names = ['$', 'fridgeToken', 'launchHash', 'params', 'window', 'history', 'sessionStorage', 'started', 'lobbyUrl', 'setDrawer', 'stopBootSplash', 'stopSoloFilePrefetch'];
    const game = new Function(...names, `${shellCode('var crashed = false', 'function resetStartState')}; return { afterCrash, checkForCrash, showStopped };`)(
      (id) => document.getElementById(id), 'f', '#fridge_token=f', new URLSearchParams({ autostart }), page, history, storage, started,
      () => 'https://cozy.example/arcade/bo1/zm-abc123', vi.fn(), vi.fn(), vi.fn(),
    );
    vi.useFakeTimers({ now: at });
    const card = document.getElementById('stopped');
    return {
      ...game,
      page,
      uncaught: (error) => listeners.error({ error }),
      stopped: () => (card.hidden ? null : document.getElementById('stopped-why').textContent),
      press: (id) => document.getElementById(id).click(),
      reloads: () => { vi.advanceTimersByTime(2000); return page.location.reload.mock.calls.length; },
      address: () => history.replaceState.mock.calls[0]?.[2],
    };
  };
  afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

  it('starts again by itself once, and then leaves the choice to the player', () => {
    const kept = {};
    const first = open(kept);
    first.afterCrash('The game crashed.');
    first.afterCrash('The game crashed.');
    expect(first.stopped()).toBe('The game crashed. Starting it again.');
    expect(first.reloads()).toBe(1);
    expect(first.address()).toBe('/arcade/bo1/web/?room=zm-abc123#fridge_token=f');

    const second = open(kept, { at: 1_200_000 });
    second.afterCrash('The game crashed.');
    expect(second.stopped()).toBe('The game crashed.');
    expect(second.reloads()).toBe(0);
    second.press('stopped-again');
    expect(second.reloads()).toBe(1);
    second.press('stopped-lobby');
    expect(second.page.location.assign).toHaveBeenCalledWith('https://cozy.example/arcade/bo1/zm-abc123');

    const later = open(kept, { at: 1_600_000 });
    later.afterCrash('The game crashed.');
    expect(later.reloads()).toBe(1);
    const byHand = open({}, { autostart: '0' });
    byHand.afterCrash('The game crashed.');
    expect([byHand.stopped(), byHand.reloads()]).toEqual(['The game crashed.', 0]);
  });

  it('does not start again behind a later message', () => {
    const game = open();
    game.afterCrash('The game crashed.');
    game.showStopped('The game could not load.', true);
    expect([game.stopped(), game.reloads()]).toEqual(['The game could not load.', 0]);
  });

  it.each([
    ['[error] [core] [t5133794840] [Sys_Error] from 821ED824 (caller 821EFC1C): Cannot unload world while it is in use', 'The game crashed. Starting it again.'],
    ['worker sent an error! blob:http://127.0.0.1/89265cd4:1: Uncaught RuntimeError: unreachable', 'The game crashed. Starting it again.'],
    ['[error] [core] [t1] rexgpu-webgpu: device lost: the GPU was reset', 'Your graphics card stopped answering. Starting it again.'],
    ['[error] [core] [t1] [Com_Error] code 1 from 823EA7F0: @XBOXLIVE_CANTJOINSESSIONGAMERUNNING', null],
    ['[warning] [krnl] [t5146603704] [hitch] frame took 615.1 ms', null],
  ])('reads the log line %s', (line, expected) => {
    const game = open();
    game.checkForCrash(line);
    expect(game.stopped()).toBe(expected);
  });

  it('notices an error inside the running game, and leaves other page errors alone', () => {
    const game = open();
    game.uncaught(new TypeError('not the game'));
    game.uncaught(undefined);
    expect(game.stopped()).toBeNull();
    game.uncaught(new WebAssembly.RuntimeError('memory access out of bounds'));
    expect(game.stopped()).toBe('The game crashed. Starting it again.');

    const loading = open({}, { started: false });
    loading.uncaught(new WebAssembly.RuntimeError('unreachable'));
    expect(loading.stopped()).toBeNull();
  });
});

describe('Messages over the game', () => {
  it('shows what is happening until play starts, and only in the title after that', () => {
    const note = { hidden: true, textContent: '' };
    const titles = [];
    const say = new Function('note', 'setStatus', `let crashed = false; let noteTimer = 0; const appendLog = () => {}; ${shellCode('var say = function(text)', 'if (!matches.supportsMatches')}; return say;`)(
      note, (text) => titles.push(text),
    );
    say('starting, the map is loading');
    expect(note).toEqual({ hidden: false, textContent: 'starting, the map is loading' });
    say('in the game');
    expect(note.hidden).toBe(true);
    say('You are in. You spawn when this round ends');
    expect(note.hidden).toBe(false);
    say('in the match');
    expect(note.hidden).toBe(true);
    expect(titles).toHaveLength(4);
  });
});

describe('Keys while a panel is open', () => {
  it('keeps new keys from the game and lets go of the ones it already holds', () => {
    const listeners = shellCode('var panelKeys', "[$('fullscreen')");
    const page = new EventTarget();
    let open = false;
    new Function('window', 'document', listeners)(page, { querySelector: () => open });
    const down = new Set();
    page.addEventListener('keydown', ({ code }) => down.add(code), true);
    page.addEventListener('keyup', ({ code }) => down.delete(code), true);
    const key = (type, code, repeat = false) => page.dispatchEvent(Object.assign(new Event(type), { code, repeat }));

    key('keydown', 'KeyW');
    open = true;
    key('keydown', 'KeyW', true);
    key('keydown', 'Enter');
    expect([...down]).toEqual(['KeyW']);
    key('keyup', 'Enter');
    key('keyup', 'KeyW');
    expect(down.size).toBe(0);

    key('keydown', 'KeyS');
    open = false;
    key('keydown', 'KeyS', true);
    expect([...down]).toEqual(['KeyS']);
    key('keyup', 'KeyS');
    expect(down.size).toBe(0);
  });
});

describe('Black Ops Zombies results', () => {
  it('sends a result that could not leave as soon as a later save works, and then knows the best round', async () => {
    const kept = new Map();
    const storage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
    const server = { up: false, saved: new Map(), asked: 0 };
    const request = async (url, { method = 'GET', body } = {}) => {
      server.asked += 1;
      if (!server.up) throw new TypeError('Failed to fetch');
      if (method === 'PUT') server.saved.set(url.split('/').at(-1), JSON.parse(body));
      const rounds = [...server.saved.values()].map((match) => match.extras.round || 0);
      return { ok: true, json: async () => (method === 'PUT' ? { match: {} } : { best_by_map: rounds.length ? [{ map: 'zombie_theater', extras: { round: Math.max(...rounds) } }] : [] }) };
    };
    const game = fakeMemory();
    const shown = [];
    const panel = { show: (facts, view) => shown.push(view.note), open: () => {}, close: () => {} };
    const token = `wp.v1.${btoa(JSON.stringify({ sub: 'u-1' }))}.x`;
    const score = followZombies({ read: game.read, matches: createMatches({ game: 'bo1', token, storage, url: 'https://api.test/matches', request }), panel });
    const see = async (state) => { game.show(state); score.check(); score.check(); await settled(); await settled(); };
    await see({ time: 1000, round: 1 });
    await see({ time: 2000, round: 9 });
    await see({ time: 3000, over: 9, totals: true });
    expect(server.saved.size).toBe(0);
    await see({ time: 100, round: 1, restart: 4 });
    server.up = true;
    await see({ time: 200, round: 2, restart: 4 });
    expect([...server.saved.values()].map((match) => match.extras.round).sort()).toEqual([2, 9]);
    const { asked } = server;
    await see({ time: 300, round: 2, restart: 4 });
    expect(server.asked).toBe(asked);
    await see({ time: 400, over: 2, totals: true, restart: 4 });
    expect(shown.at(-1)).toContain('Your best on this map is round 9.');
  });

  it('saves each round and the end of the game under one match, then shows it with the best round', async () => {
    const { saves, panel, score, see, matches } = follow({ best: 2 });
    await settled();
    expect(matches.flush).toHaveBeenCalled();
    see({ time: 1000, round: 1, seats: [{ points: 500 }] });
    see({ time: 2000, round: 1, seats: [{ points: 900, kills: 5, headshots: 2 }] });
    see({ time: 3000, round: 1, seats: [{ points: 150, kills: 5, headshots: 2 }] });
    see({ time: 4000, round: 2, seats: [{ points: 250, kills: 6, headshots: 2 }] });
    see({ time: 5000, round: 3, seats: [{ points: 250, kills: 6, headshots: 2, downs: 1 }] });
    expect(score.showing()).toBe(false);
    see({ time: 6000, over: 3, seats: [{ points: 250, kills: 6, headshots: 2, downs: 1 }] });
    see({ time: 7000, over: 3, totals: true, seats: [{ points: 1010, kills: 6, headshots: 2, downs: 1 }] }, 5);
    await settled();
    expect(saves).toHaveLength(1);
    expect(saves[0].about).toEqual({ mode: 'zclassic', map: 'zombie_theater', room: 'zm-abc123' });
    expect(saves[0].sent).toEqual([
      ['update', { kills: 6, extras: { points: 1000, players: 1, headshots: 2, downs: 0, revives: 0, round: 2 } }],
      ['update', { kills: 6, extras: { points: 1000, players: 1, headshots: 2, downs: 1, revives: 0, round: 3 } }],
      ['end', { kills: 6, extras: { points: 1010, players: 1, headshots: 2, downs: 1, revives: 0, round: 3 } }],
    ]);
    expect(last(panel)).toMatchObject({
      title: 'Game over', news: 'You survived 3 rounds', note: 'Your best round on this map.', saved: { match: {}, rank: { level: 2 } },
      highlights: [
        { label: 'Points', value: '1,010' }, { label: 'Kills', value: '6' }, { label: 'Headshots', value: '2' }, { label: 'Downs', value: '1' },
      ],
    });
    expect(panel.seen).toContainEqual(['open', { waitingFor: '' }]);
    expect(score.showing()).toBe(true);
  });

  it('keeps an earlier best round, and says nothing about it when the account cannot be reached', async () => {
    const kept = follow({ best: 14 });
    const offline = follow();
    for (const { see } of [kept, offline]) {
      await settled();
      see({ time: 1000, round: 1, seats: [{}] });
      see({ time: 2000, over: 1, totals: true, seats: [{}] });
    }
    expect(last(kept.panel).note).toBe('Your best on this map is round 14.');
    expect(last(offline.panel).note).toBe('');
  });

  it('says nothing about a best round without an account', async () => {
    const { see, panel } = follow({ best: 0, signedIn: false });
    await settled();
    see({ time: 1000, round: 3, seats: [{}] });
    see({ time: 2000, over: 3, totals: true, seats: [{}] });
    expect(last(panel).note).not.toContain('best on this map');
    see({ time: 100, round: 1, seats: [{}] });
    see({ time: 2000, over: 1, totals: true, seats: [{}] });
    expect(last(panel).note).toBe('');
  });

  it('counts a round reached before the player started the map again themselves', async () => {
    const { see, panel } = follow({ best: 5 });
    await settled();
    see({ time: 1000, round: 1, seats: [{}] });
    see({ time: 9000, round: 10, seats: [{}] });
    see({ time: 300, restart: 4, round: 1, seats: [{}] });
    await settled();
    see({ time: 900, restart: 4, over: 7, totals: true, seats: [{}] });
    expect(last(panel).note).toBe('Your best on this map is round 10.');
  });

  it('lists friends beside your own numbers, also those who left', () => {
    const { see, panel, saves } = follow({ waitingFor: 'Waiting for the host' });
    const nikolai = { id: 1, name: 'Nikolai', points: 700, kills: 4 };
    see({ me: 1, time: 1000, round: 1, seats: [{ points: 500, kills: 1 }, nikolai] });
    see({ me: 1, time: 2000, round: 1, seats: [nikolai] });
    see({ me: 1, time: 3000, over: 1, totals: true, seats: [{ ...nikolai, revives: 1 }] });
    expect(last(panel).board).toEqual({
      columns: ['Player', 'Points', 'Kills', 'Headshots', 'Downs', 'Revives'],
      teams: [{
        name: '2 players', ours: true, players: [
          { name: 'Nikolai', me: true, cells: ['700', '4', '0', '0', '1'] },
          { name: 'Dempsey', me: false, cells: ['500', '1', '0', '0', '0'] },
        ],
      }],
    });
    expect(panel.seen).toContainEqual(['open', { waitingFor: 'Waiting for the host' }]);
    expect(saves[0].sent.at(-1)[1].extras.players).toBe(2);
  });

  it('starts a new match when the map starts again, and ignores a reading caught halfway', () => {
    const { see, saves, score } = follow();
    see({ time: 1000, round: 1, seats: [{}] });
    see({ time: 2000, round: 4, seats: [{ kills: 20 }] }, 1);
    see({ time: 2100, round: 1, seats: [{ kills: 3 }] });
    expect(saves[0].sent).toEqual([]);
    see({ time: 3000, over: 1, totals: true, seats: [{ kills: 3 }] });
    expect(score.showing()).toBe(true);
    see({ time: 4000, restart: 4, round: 1, seats: [{}] });
    expect(score.showing()).toBe(false);
    expect(saves).toHaveLength(2);
    see({ time: 9000, restart: 4, round: 5, seats: [{ kills: 31 }] });
    see({ time: 400, restart: 4, round: 1, seats: [{ kills: 1 }] });
    expect(saves[1].sent.at(-1)).toEqual(['end', expect.objectContaining({ kills: 31 })]);
    see({ time: 500, round: 1, seats: [{}] });
    see({ time: 600, over: 1, totals: true, seats: [{}] });
    expect(saves).toHaveLength(4);
    expect(saves[2].sent).toEqual([]);
    expect(saves[3].sent.at(-1)[1].kills).toBe(0);
  });

  it('shows a game the host left, and carries on with it after a dropped connection', () => {
    const { game, see, saves, panel, score } = follow({ waitingFor: 'Waiting for the host' });
    see({ me: 1, time: 1000, round: 1, seats: [{ id: 1, points: 500 }] });
    see({ me: 1, time: 5000, round: 6, seats: [{ id: 1, points: 900, kills: 30, downs: 1 }] });
    game.disconnect();
    score.check();
    score.leave('The host left or the connection dropped.');
    expect(last(panel)).toMatchObject({ title: 'Round 6', note: 'The host left or the connection dropped.' });
    game.connect();
    see({ me: 1, watching: 0, time: 8000, round: 7, seats: [{ id: 1 }] });
    expect(score.showing()).toBe(false);
    expect(score.waitingToSpawn()).toBe(true);
    see({ me: 1, time: 9000, round: 8, seats: [{ id: 1, points: 400, kills: 4 }] });
    expect(score.waitingToSpawn()).toBe(false);
    see({ me: 1, watching: 0, time: 9500, round: 8, seats: [{ id: 1, points: 400, kills: 4 }] });
    expect(score.waitingToSpawn()).toBe(false);
    see({ me: 1, time: 9900, over: 8, totals: true, seats: [{ id: 1, points: 450, kills: 5 }] });
    expect(saves).toHaveLength(1);
    expect(saves[0].sent.map(([how]) => how)).toEqual(['update', 'update', 'update', 'update', 'end']);
    expect(saves[0].sent.at(-1)[1]).toEqual({ kills: 35, extras: { points: 1350, players: 1, headshots: 0, downs: 1, revives: 0, round: 8 } });
  });

  it('ends a Dead Ops Arcade game on its own game over text, and keeps one that was closed early', () => {
    const { see, saves, panel, score } = follow();
    const deadOps = { map: 'zombietron', seats: [{ points: 4000, kills: 60 }] };
    see({ ...deadOps, time: 1000 });
    score.keep();
    expect(saves[0]).toMatchObject({ about: { mode: 'zdoa', map: 'zombietron' }, sent: [['update', { kills: 60 }]] });
    see({ ...deadOps, time: 2000, hud: [{ type: 1, text: 6, corner: 0x77 }, { type: 1, text: 7, corner: 0x77 }] });
    expect(last(panel)).toMatchObject({ title: 'Game over', news: 'You survived 9 rounds' });
    expect(saves[0].sent.at(-1)).toEqual(['end', { kills: 60, extras: { points: 4000, players: 1, round: 9 } }]);
    see({ ...deadOps, time: 100, restart: 4 });
    see({ ...deadOps, time: 100, restart: 0, seats: [{}] });
    expect(saves[1].sent).toEqual([['end', expect.objectContaining({ kills: 60 })]]);
  });

  it('follows Moon from its opening, where no round is drawn and a text stays behind', () => {
    const { see, saves, panel, score } = follow();
    const left = { type: 1, text: 5, corner: 0x77 };
    see({ map: 'zombie_moon', time: 1000, seats: [{ points: 500 }] });
    see({ map: 'zombie_moon', time: 5000, hud: [left, { type: 4, material: 3 }], seats: [{ points: 900, kills: 12 }] });
    expect(score.showing()).toBe(false);
    see({ map: 'zombie_moon', time: 9000, over: 3, totals: true, seats: [{ points: 950, kills: 13 }] });
    expect(last(panel).news).toBe('You survived 3 rounds');
    expect(saves).toHaveLength(1);
    expect(saves[0].sent.at(-1)[1].extras.round).toBe(3);

    const opening = follow();
    opening.see({ map: 'zombie_moon', time: 1000, seats: [{ points: 500 }] });
    opening.see({ map: 'zombie_moon', time: 3000, totals: true, hud: [{ type: 1, text: 3, corner: 0x77 }, left], seats: [{ points: 700, kills: 4 }] });
    expect(last(opening.panel).title).toBe('Game over');
  });

  it('remembers a best round that has not reached the account yet', async () => {
    const { see, panel, matches } = follow({ best: 0 });
    await settled();
    expect(matches.flush).toHaveBeenCalled();
    matches.start = () => ({ update: async () => null, end: async () => null });
    see({ time: 1000, round: 1, seats: [{}] });
    see({ time: 2000, over: 20, totals: true, seats: [{}] });
    await settled();
    see({ time: 1000, restart: 4, round: 1, seats: [{}] });
    see({ time: 2000, restart: 4, over: 5, totals: true, seats: [{}] });
    expect(last(panel)).toMatchObject({ news: 'You survived 5 rounds', note: 'Your best on this map is round 20.' });
  });

  it('takes the last numbers when the map closes right after game over', () => {
    const { see, saves, panel, score } = follow();
    see({ time: 1000, round: 1, seats: [{ points: 500, kills: 3 }] });
    see({ time: 2000, over: 1, seats: [{ points: 500, kills: 3 }] });
    score.leave('The host left or the connection dropped.');
    expect(last(panel).note).toBe('');
    expect(saves[0].sent).toEqual([['end', expect.objectContaining({ kills: 3 })]]);
  });

  it('does not count a game you joined halfway as a best round', async () => {
    const { see, saves, panel, score } = follow({ best: 3 });
    await settled();
    see({ me: 1, watching: 0, time: 5000, round: 9, seats: [{}, { id: 1, name: 'Nikolai' }] });
    expect(score.waitingToSpawn()).toBe(true);
    see({ me: 1, time: 6000, round: 10, seats: [{}, { id: 1, name: 'Nikolai' }] });
    expect(score.waitingToSpawn()).toBe(false);
    see({ me: 1, time: 7000, over: 10, totals: true, seats: [{}, { id: 1, name: 'Nikolai' }] });
    expect(saves[0].sent.at(-1)[1].extras).toMatchObject({ joined_round: 9, last_round: 10 });
    expect(saves[0].sent.at(-1)[1].extras.round).toBeUndefined();
    expect(last(panel).note).toBe('You joined in round 9, so this game is not counted as a best round.');
  });

  it('does not count a game that was carried on as a best round, but counts the next one', async () => {
    const { see, saves, panel } = follow({ best: 3, resumedAt: 9 });
    await settled();
    see({ time: 1000, round: 1, seats: [{}] });
    see({ time: 2000, round: 9, seats: [{}] });
    see({ time: 3000, over: 12, totals: true, seats: [{}] });
    expect(saves[0].sent.at(-1)[1].extras).toMatchObject({ joined_round: 9, last_round: 12 });
    expect(saves[0].sent.at(-1)[1].extras.round).toBeUndefined();
    expect(last(panel).note).toBe('You carried on from round 9, so this game is not counted as a best round.');
    see({ time: 100, restart: 4, round: 1, seats: [{}] });
    see({ time: 200, restart: 4, over: 4, totals: true, seats: [{}] });
    expect(saves[1].sent.at(-1)[1].extras.round).toBe(4);
    expect(last(panel).note).toBe('Your best round on this map.');
  });

  it('saves the game so far when the page closes, but not one that is over', () => {
    const { see, saves, score } = follow();
    score.keep();
    see({ time: 1000, round: 1, seats: [{ kills: 2 }] });
    score.keep();
    expect(saves[0].sent).toHaveLength(1);
    see({ time: 2000, over: 1, totals: true, seats: [{ kills: 2 }] });
    score.keep();
    expect(saves[0].sent.map(([how]) => how)).toEqual(['update', 'end']);
  });

  it('works with the shared saver and panel the game page loads', async () => {
    const game = fakeMemory();
    vi.stubGlobal('HEAPU8', game.bytes);
    const account = btoa(JSON.stringify({ sub: 'u-1' }));
    const request = vi.fn(async (url, { method } = {}) => Response.json(
      method === 'PUT' ? { match: {}, rank: { level: 3, left: 100, fraction: 0.5 } } : { recent: [], best_by_map: [{ map: 'zombie_theater', extras: { round: 9 } }] },
    ));
    const matches = createMatches({ game: 'bo1', token: `wp.v1.${account}.sig`, url: 'https://api.example.test/arcade/matches', request });
    const onLobby = vi.fn();
    const score = openScore(game.engine, { solo: true }, { matches, createPanel: createAfterMatch, room: 'zm-abc123', onLobby });
    const shown = () => document.querySelector('.cozy-after');
    const button = (name) => [...shown().querySelectorAll('button')].find((node) => node.textContent === name);
    await settled();
    const play = (state) => { game.show(state); score.check(); score.check(); };
    play({ time: 1000, round: 1, seats: [{ points: 500 }] });
    play({ time: 2000, over: 1, totals: true, seats: [{ points: 700, kills: 2 }] });
    await vi.waitFor(() => expect(shown().textContent).toContain('Saved to your profile'));
    expect(shown().textContent).toMatch(/Game overYou survived 1 roundPoints700Kills2Headshots0Downs0.*Level 3.*Your best on this map is round 9\./);
    expect(JSON.parse(request.mock.calls.at(-1)[1].body)).toMatchObject({ game: 'bo1', mode: 'zclassic', room: 'zm-abc123', kills: 2, extras: { round: 1, points: 700 } });
    button('Change map').click();
    expect(onLobby).toHaveBeenCalled();
    button('Play again').click();
    expect(score.pressed()).toBe(true);
    expect(shown().textContent).toContain('Starting the next game');
    score.close();
    expect([shown().hidden, score.pressed()]).toEqual([true, false]);
    score.wait('Waiting for your friends', 'Keep this page open.');
    expect(shown().querySelector('.cozy-after-box').textContent).not.toMatch(/Saving|Saved|Kills/);
    expect(shown().querySelector('.cozy-after-board').hidden).toBe(true);
    vi.unstubAllGlobals();
  });

  it('decides custom games from live dvars, excludes them from best rounds, and notes it in the panel', async () => {
    document.body.replaceChildren();
    const game = fakeMemory();
    let buf = '';
    let lastVal = '';
    const dvars = { mutator_quickStart: '1', mutator_headshotsOnly: '1' };
    Object.assign(game.engine, {
      _rex_bo1_cmd_char(code) { buf = code === 0 ? '' : buf + String.fromCharCode(code); },
      _rex_bo1_dvar_query() { lastVal = String(dvars[buf] ?? ''); buf = ''; return lastVal.length; },
      _rex_bo1_dvar_char(i) { return lastVal.charCodeAt(i) || 0; },
    });
    vi.stubGlobal('HEAPU8', game.bytes);
    const sent = [];
    const matches = {
      signedIn: true,
      flush: vi.fn(async () => {}),
      history: vi.fn(async () => ({ best_by_map: [{ map: 'zombie_theater', extras: { round: 4 } }] })),
      start: () => ({ update: async () => null, end: async (facts) => { sent.push(facts); return { ok: true }; } }),
    };
    const score = openScore(game.engine, { solo: true }, { matches, createPanel: createAfterMatch, onLobby: () => {} });
    await settled();
    const play = (state) => { game.show(state); score.check(); score.check(); };
    play({ time: 1000, round: 5, seats: [{ points: 500 }] });
    play({ time: 2000, over: 12, totals: true, seats: [{ points: 3200, kills: 40, headshots: 40 }] });
    await settled();
    expect(document.querySelector('.cozy-after').textContent).toContain('Custom game (Start at round 5, Headshots only), so this game is not counted as a best round.');
    expect(document.querySelector('.cozy-after').textContent).not.toContain('You joined in round 5');
    expect(sent[0].extras).toMatchObject({ custom: true, last_round: 12, custom_rules: 'Start at round 5, Headshots only' });
    expect(sent[0].extras.round).toBeUndefined();

    dvars.mutator_quickStart = '0';
    dvars.mutator_headshotsOnly = '0';
    play({ time: 1000, restart: 4, round: 1, seats: [{ points: 500 }] });
    play({ time: 2000, restart: 4, over: 3, totals: true, seats: [{ points: 900, kills: 8 }] });
    await settled();
    expect(sent[1].extras.round).toBe(3);
    expect(sent[1].extras.custom).toBeUndefined();
    expect(document.querySelector('.cozy-after').textContent).toContain('Your best on this map is round 4.');
    vi.unstubAllGlobals();
  });
});
