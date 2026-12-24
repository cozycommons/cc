import { describe, expect, it, vi } from 'vitest';
import {
  botTeams, hostCommands, matchFromParams, matchLine, openProgress, readProgress, runMatch, supportsMatches, writeProgress,
} from '../../../backend/arcade/bo1_web/match.mjs';
import { readProgress as savedBytes } from '../../../backend/arcade/bo1_web/progress.mjs';
import { savedGame } from './bo1SavedGame.fixture.js';

vi.mock('../../../backend/arcade/bo1_web/board.mjs', async (original) => ({
  ...await original(), readBoard: (game) => game.board?.() ?? null,
  autoAssign: (game) => game.teamMenu?.() ?? '', keepTeams: (game, on) => { game.keepsTeams = on; },
}));

const params = (text) => matchFromParams(new URLSearchParams(text));

function memoryStorage() {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
}

function fakeGame({ size = 4, states = [0] } = {}) {
  const block = Array.from({ length: size }, () => 0);
  const ran = [];
  let line = '';
  return {
    ran,
    block,
    version: 0,
    joins: 0,
    _rex_bo1_cmd_char(code) { if (code) line += String.fromCharCode(code); else { ran.push(line); line = ''; } },
    typed() { const text = line; line = ''; return text; },
    _rex_bo1_progress_size: () => size,
    _rex_bo1_progress_put(i, v) { block[i] = v; },
    _rex_bo1_progress_get: (i) => block[i],
    _rex_bo1_progress_begin() { this.version += 1; },
    _rex_bo1_progress_version() { return this.version; },
    _rex_bo1_join_begin() { this.joins += 1; },
    _rex_bo1_join_searching: () => 0,
    _rex_bo1_client_state: () => (states.length > 1 ? states.shift() : states[0]),
  };
}

const forChecks = (n) => { let left = n; return () => (left -= 1) >= 0; };

describe('Black Ops match start', () => {
  it('starts the chosen Zombies map at once when alone', async () => {
    const solo = params('mode=zm&match=host&map=zombie_moon&players=1');
    expect(solo).toEqual({ solo: true, map: 'zombie_moon' });
    expect(params('mode=zm&match=host&map=mp_nuked;quit&players=9')).toEqual({ zombies: true, kind: 'host', map: 'zombie_theater', players: 4 });
    expect(params('mode=zm&match=join&map=zombie_moon&players=1')).toBeNull();
    expect(params('mode=zm&match=join&map=zombie_moon')).toBeNull();
    expect(params('mode=zm&match=host&map=zombie_moon&players=1&friends=1')).toEqual({ zombies: true, kind: 'host', map: 'zombie_moon', players: 1 });
    const game = fakeGame();
    await runMatch(game, solo, { sleep: async () => {}, running: forChecks(3) });
    expect(game.ran).toEqual(['map zombie_moon']);
    expect(game.version).toBe(0);
  });

  function fakeRoom(steps) {
    let at = 0;
    let frames = 0;
    const game = fakeGame();
    const now = () => steps[Math.min(at, steps.length - 1)];
    return Object.assign(game, {
      _rex_bo1_client_state: () => now().state ?? 10,
      _rex_bo1_in_menus: () => now().menus ?? 1,
      _rex_bo1_party_count: () => now().party ?? 0,
      _rex_webgpu_presented_frames: () => frames,
      next: () => { at += 1; frames += now().frames ?? 60; },
    });
  }
  const stretch = (checks, step) => Array.from({ length: checks }, () => step);
  async function playRoom(query, steps) {
    const game = fakeRoom(steps);
    const said = [];
    let left = steps.length;
    await runMatch(game, params(`mode=zm&players=2&${query}`), {
      say: (text) => said.push(text), sleep: async () => { left -= 1; game.next(); }, running: () => left > 0,
    });
    return { game, said };
  }

  it('hosts Zombies co-op: opens the room in the menus, waits for everyone, then starts', async () => {
    const { game, said } = await playRoom('match=host&map=zombie_pentagon', [
      ...stretch(5, { state: 0, menus: 0 }), ...stretch(4, {}), ...stretch(3, { party: 1 }), { party: 2 },
      ...stretch(3, { state: 6, menus: 0, party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 }),
    ]);
    expect(said).toEqual([
      'waiting for friends: 1 of 2 players', 'starting with 2 of 2 players', 'in the game',
    ]);
    expect(game.ran).toContain('set ui_mapname zombie_pentagon');
    expect(game.ran.indexOf('xpartygo')).toBeGreaterThan(game.ran.indexOf('xstartpartyhost'));
    expect(game.ran.some((line) => line.startsWith('map '))).toBe(false);
    expect(game.joins).toBe(0);
  });

  it('sends nothing to the game before the Zombies menus are up', async () => {
    const { game } = await playRoom('match=host', [...stretch(9, { state: 0, menus: 0 }), ...stretch(2, {})]);
    expect(game.ran).toEqual([]);
  });

  it('joins Zombies co-op, searches again until the host is there and after the host leaves', async () => {
    const { game, said } = await playRoom('match=join', [
      ...stretch(30, {}), ...stretch(3, { party: 2 }), ...stretch(4, { state: 10, menus: 0, party: 2 }), ...stretch(40, {}),
    ]);
    expect(said.slice(0, 5)).toEqual([
      'looking for the host', 'no open game yet. You join as soon as the host opens one', 'in the room, waiting for the host to start',
      'in the game', 'looking for the host',
    ]);
    expect(game.joins).toBeGreaterThan(2);
    expect(game.ran).not.toContain('xpartygo');
  });

  it('starts the next Zombies game from the same room, without the friends who left', async () => {
    const steps = [
      ...stretch(5, { party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 }),
      ...stretch(45, { party: 1 }), ...stretch(3, { state: 10, menus: 0, party: 1 }),
    ];
    const host = await playRoom('match=host', steps);
    expect(host.said).toContain('starting with 1 of 2 players');
    expect(host.game.ran.filter((line) => line === 'xstartpartyhost')).toHaveLength(1);
    expect(host.game.ran.filter((line) => line === 'xpartygo')).toHaveLength(2);
    expect(host.game.ran.lastIndexOf('set cl_timeout 600')).toBeGreaterThan(host.game.ran.indexOf('set cl_timeout 60'));

    const guest = await playRoom('match=join', steps);
    expect(guest.game.ran.filter((line) => line === 'xsignin')).toHaveLength(1);
    expect(guest.game.joins).toBe(0);
  });

  it('waits out long stalls on a first visit before it shortens the timeouts', async () => {
    const playing = { state: 10, menus: 0, party: 2 };
    const lobby = stretch(5, { party: 2 });
    const stalled = await playRoom('match=join', [...lobby, ...Array.from({ length: 9 }, () => [...stretch(12, playing), { ...playing, frames: 0 }]).flat()]);
    expect(stalled.game.ran).toContain('set cl_timeout 60');
    expect(stalled.game.ran).not.toContain('set cl_timeout 15');
    const smooth = await playRoom('match=join', [...lobby, ...stretch(60, playing)]);
    expect(smooth.game.ran.filter((line) => line === 'set cl_timeout 15')).toHaveLength(1);
  });

  it('shows why the Zombies game stopped, leaves the notice and looks for the host again', async () => {
    const steps = [
      ...stretch(5, { party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 }),
      ...stretch(12, { state: 0, menus: 0 }), ...stretch(40, {}),
    ];
    const game = fakeRoom(steps);
    let text = 'Server Disconnected';
    let left = steps.length;
    const said = [];
    Object.assign(game, {
      _rex_bo1_dvar_query: () => {
        const asked = game.typed();
        return asked === 'com_errorMessage' && left < 52 ? text.length : 0;
      },
      _rex_bo1_dvar_char: (i) => text.charCodeAt(i),
    });
    await runMatch(game, params('mode=zm&match=join&players=2'), {
      say: (line) => said.push(line),
      sleep: async () => { left -= 1; game.next(); if (game.ran.includes('set com_errorMessage ""')) text = ''; },
      running: () => left > 0,
    });
    expect(said).toContain('Server Disconnected. Going back to the menus');
    expect(said.lastIndexOf('looking for the host')).toBeGreaterThan(said.indexOf('Server Disconnected. Going back to the menus'));
    expect(game.ran.filter((line) => line === 'set com_errorMessage ""')).toHaveLength(1);
    expect(game.joins).toBeGreaterThan(0);
  });

  function fakeScore(overrides = {}) {
    const seen = [];
    const note = (what) => (...args) => { seen.push([what, ...args]); };
    return {
      seen, check() {}, leave: note('leave'), next: note('next'), wait: note('wait'), close: note('close'), hold: note('hold'),
      showing: () => false, pressed: () => false, waitingToSpawn: () => false, ...overrides,
    };
  }
  async function playScored(query, steps, score, extra = {}) {
    const game = Object.assign(fakeRoom(steps), extra);
    const said = [];
    let left = steps.length;
    await runMatch(game, params(`mode=zm&${query}`), {
      score, say: (text) => said.push(text), sleep: async () => { left -= 1; game.next(); }, running: () => left > 0,
    });
    return { game, said };
  }

  it('holds a finished solo game until Play again, then starts the map once', async () => {
    let checks = 0;
    let pressed = false;
    let showing = false;
    const score = fakeScore({
      check() { checks += 1; if (checks === 3) showing = true; if (checks === 6) pressed = true; },
      showing: () => showing, pressed: () => pressed, close() { showing = pressed = false; },
    });
    const { game, said } = await playScored('match=host&players=1&map=zombie_moon', stretch(20, { state: 10, menus: 0 }), score);
    expect(game.ran).toEqual(['map zombie_moon', 'fast_restart']);
    expect(said).toEqual(['starting your map', 'in the game', 'starting a new game', 'in the game']);
    expect(score.seen).toEqual([['hold', true], ['hold', true], ['hold', true], ['hold', false]]);
  });

  it('counts a solo game as left once the menus are up, and Play again works from there', async () => {
    let left = false;
    const score = fakeScore({ leave() { left = true; }, showing: () => left, pressed: () => left, close() { left = false; } });
    const { game } = await playScored('match=host&players=1&map=zombie_moon', [...stretch(3, { menus: 0 }), ...stretch(5, {}), ...stretch(6, { menus: 0 })], score);
    expect(game.ran).toEqual(['map zombie_moon', 'map zombie_moon']);
    expect(score.seen).toEqual([]);
  });

  const coop = [...stretch(5, { party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 }), ...stretch(8, { party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 })];
  it('lets the host start the next co-op game early', async () => {
    let pressed = false;
    const score = fakeScore({ showing: () => true, next() { pressed = true; }, pressed: () => pressed, close() { pressed = false; } });
    const { game } = await playScored('match=host&players=2', coop, score);
    expect(game.ran.filter((line) => line === 'xpartygo')).toHaveLength(2);
    const waiting = fakeScore({ showing: () => true });
    const patient = await playScored('match=host&players=2', coop, waiting);
    expect(patient.game.ran.filter((line) => line === 'xpartygo')).toHaveLength(1);
    expect(waiting.seen).toContainEqual(['next', 15]);
  });

  it('gives guests a moment to get back when the host presses Play again before the game has closed', async () => {
    let pressed = true;
    const score = fakeScore({ pressed: () => pressed, close() { pressed = false; } });
    const { game } = await playScored('match=host&players=2', [...stretch(5, { party: 2 }), ...stretch(2, { menus: 0, party: 2 }), ...stretch(10, { party: 2 })], fakeScore({ ...score, close() {} }));
    expect(game.ran.filter((line) => line === 'xpartygo')).toHaveLength(1);
    const enough = await playScored('match=host&players=2', [...stretch(5, { party: 2 }), ...stretch(2, { menus: 0, party: 2 }), ...stretch(16, { party: 2 })], fakeScore({ ...score, close() {} }));
    expect(enough.game.ran.filter((line) => line === 'xpartygo')).toHaveLength(2);
  });

  it('follows a guest into the next game, however short the stop in the menus was', async () => {
    for (const stop of [1, 7]) {
      let checks = 0;
      const score = fakeScore({ check() { checks += 1; } });
      const { said } = await playScored('match=join&players=2', [
        ...stretch(5, { party: 2 }), ...stretch(3, { menus: 0, party: 2 }), ...stretch(stop, { party: 2 }), ...stretch(12, { menus: 0, party: 2 }),
      ], score);
      expect(said.filter((text) => text === 'in the game')).toHaveLength(2);
      expect(score.seen.map(([what]) => what)).toEqual(['close', 'close', 'leave', 'close']);
      expect(checks).toBeGreaterThan(9);
    }
  });

  it('looks for the host again when the map a guest was loading never comes', async () => {
    const { said } = await playRoom('match=join', [...stretch(5, { party: 2 }), ...stretch(3, { state: 6, menus: 0 }), ...stretch(20, {})]);
    expect(said.filter((text) => text === 'looking for the host')).toHaveLength(2);
    expect(said).not.toContain('the map did not start. Reload the page to try again');
  });

  it('does not start alone on an old press when the room had to be opened again', async () => {
    let pressed = false;
    let showing = false;
    const score = fakeScore({
      leave() { showing = true; }, showing: () => showing, pressed: () => pressed,
      next(seconds) { pressed = Boolean(seconds); }, close() { showing = pressed = false; },
    });
    const { said } = await playScored('match=host&players=3', [
      ...stretch(5, { party: 3 }), ...stretch(3, { menus: 0, party: 3 }), ...stretch(6, {}), ...stretch(20, { party: 1 }), ...stretch(3, { party: 3 }),
    ], score);
    expect(said.filter((text) => text.startsWith('starting'))).toEqual(['starting with 3 of 3 players', 'starting with 3 of 3 players']);
    expect(said).toContain('waiting for friends: 1 of 3 players');
  });

  it('waits longer for friends in Dead Ops Arcade, where nobody can join later', async () => {
    const steps = [...stretch(100, { party: 1 }), ...stretch(3, { party: 2 })];
    const started = async (map) => (await playScored(`match=host&players=2&map=${map}`, steps, fakeScore(), { _rex_bo1_late_join: () => 1 })).said;
    expect(await started('zombietron')).toContain('starting with 2 of 2 players');
    expect(await started('zombie_theater')).toContain('starting with 1 of 2 players');
  });

  it('tells a late friend to keep the page open while there is no game to join', async () => {
    const score = fakeScore();
    await playScored('match=join&players=2', stretch(30, {}), score);
    expect(score.seen).toEqual([['wait', 'Waiting for your friends', expect.stringContaining('Keep this page open')]]);
  });

  it('lets friends into a running game only when the game can take them', async () => {
    const steps = [...stretch(5, { party: 1 }), ...stretch(40, { state: 10, menus: 0, party: 1 })];
    const allowed = 'set party_joinInProgressAllowed 1';
    const ready = await playScored('match=host&players=1&friends=1', steps, fakeScore(), { _rex_bo1_late_join: () => 1 });
    expect(ready.game.ran).toContain(allowed);
    expect(ready.game.ran).toContain('xpartygo');
    const unknownMap = await playScored('match=host&players=1&friends=1', steps, fakeScore(), { _rex_bo1_late_join: () => 0 });
    const olderGame = await playScored('match=host&players=1&friends=1', steps, fakeScore());
    const deadOps = await playScored('match=host&players=1&friends=1&map=zombietron', steps, fakeScore(), { _rex_bo1_late_join: () => 1 });
    for (const { game } of [unknownMap, olderGame, deadOps]) expect(game.ran).not.toContain(allowed);
  });

  it('says when a friend who joined halfway will spawn', async () => {
    let checks = 0;
    const score = fakeScore({ check() { checks += 1; }, waitingToSpawn: () => checks > 1 && checks < 5 });
    const { said } = await playScored('match=join&players=2', [...stretch(5, { party: 2 }), ...stretch(12, { state: 10, menus: 0, party: 2 })], score);
    expect(said.slice(-3)).toEqual(['in the game', 'You are in. You spawn when this round ends', 'in the game']);
  });

  it('says so when the Zombies map takes minutes to load, and still follows the game once it is there', async () => {
    const slow = [...stretch(5, { party: 2 }), ...stretch(310, { state: 6, menus: 0, party: 2 }), ...stretch(10, { menus: 0, party: 2 }), ...stretch(12, { party: 2 })];
    for (const kind of ['host', 'join']) {
      let checks = 0;
      const { game, said } = await playScored(`match=${kind}&players=2`, slow, fakeScore({ check() { checks += 1; } }));
      expect(said).toContain('the map takes very long to load. Reload the page if nothing changes');
      expect(said).toContain('in the game');
      expect(checks).toBeGreaterThan(5);
      expect(game.ran.filter((line) => line === 'xstartpartyhost')).toHaveLength(kind === 'host' ? 1 : 0);
    }
  });

  it('looks for the host at once after a drop, instead of waiting for a next game it is not in', async () => {
    const { game } = await playRoom('match=join', [...stretch(5, { party: 2 }), ...stretch(3, { menus: 0, party: 2 }), ...stretch(8, {})]);
    expect(game.joins).toBeGreaterThan(0);
  });

  it('counts the players that are there when more came than the game was opened for', async () => {
    const { said } = await playScored('match=host&players=1&friends=1', [
      ...stretch(5, { party: 1 }), ...stretch(3, { menus: 0, party: 1 }), ...stretch(30, { party: 2 }), ...stretch(3, { menus: 0, party: 2 }),
    ], fakeScore());
    expect(said.filter((text) => /friends|starting/.test(text))).toEqual(['starting with 1 player', 'starting with 2 players']);
  });

  it('tells a guest that the next map is loading, not that the last game is over', async () => {
    const { said } = await playRoom('match=join', [
      ...stretch(5, { party: 2 }), ...stretch(3, { menus: 0, party: 2 }), ...stretch(8, { party: 2 }), ...stretch(6, { state: 6, menus: 0, party: 2 }), ...stretch(3, { menus: 0, party: 2 }),
    ]);
    expect(said.slice(-3)).toEqual(['the game is over, waiting for the host', 'starting, the map is loading', 'in the game']);
  });

  it('opens no countdown for a game that stopped before it had a result, and forgets an old press', async () => {
    let pressed = true;
    const score = fakeScore({ pressed: () => pressed, close() { pressed = false; } });
    const { said } = await playScored('match=host&players=3', [
      ...stretch(5, { party: 3 }), ...stretch(3, { menus: 0, party: 3 }), ...stretch(20, {}), ...stretch(8, { party: 1 }), ...stretch(3, { party: 3 }),
    ], score);
    expect(score.seen.map(([what]) => what)).not.toContain('next');
    expect(said.filter((text) => text.startsWith('starting'))).toEqual(['starting with 3 of 3 players', 'starting with 3 of 3 players']);
  });

  it('reads known matches, drops anything that is not a plain name and keeps to 18 players', () => {
    expect(params('mode=zm&match=classes')).toBeNull();
    expect(params('mode=mp')).toBeNull();
    expect(params('mode=mp&match=host&map=mp_nuked;quit&gametype=dom&bots=99&players=2&bot_difficulty=god'))
      .toEqual({ kind: 'host', map: 'mp_nuked', gametype: 'dom', difficulty: 'normal', bots: 16, players: 2 });
  });

  it('keeps people together and splits the bots to even the teams', () => {
    expect(botTeams({ bots: 9, players: 1, gametype: 'tdm' })).toEqual({ friends: 5, enemies: 5, people: 1 });
    expect(botTeams({ bots: 7, players: 2, gametype: 'tdm' })).toEqual({ friends: 5, enemies: 4, people: 2 });
    expect(botTeams({ bots: 2, players: 4, gametype: 'dom' })).toEqual({ friends: 4, enemies: 2, people: 4 });
    expect(botTeams({ bots: 5, players: 1, gametype: 'dm' })).toEqual({ friends: 0, enemies: 5, people: 1 });
    // The game turns a team of 0 into 6, and adds bots whenever the teams add up to more than the people.
    for (const [players, gametype] of [[2, 'tdm'], [3, 'tdm'], [4, 'dom'], [1, 'dm'], [2, 'dm']]) {
      const { friends, enemies, people } = botTeams({ bots: 0, players, gametype });
      expect(Math.min(friends, enemies)).toBeGreaterThan(0);
      expect(people).toBeGreaterThanOrEqual(friends + enemies);
    }
  });

  it('says which map, mode and bots a match has in the words players know', () => {
    const line = (query) => matchLine(params(`mode=mp&match=host&${query}`));
    expect(line('map=mp_nuked&gametype=tdm&bots=5')).toBe('Nuketown, Team Deathmatch, 5 bots');
    expect(line('map=mp_duga&gametype=dm&bots=0')).toBe('Grid, Free-for-All, no bots');
    expect(line('map=mp_villa&gametype=dom&bots=1&players=2')).toBe('Villa, Domination, 1 bot');
    expect(line('map=mp_nuked&gametype=tdm&bots=0&players=2')).toBe('Nuketown, Team Deathmatch, no bots');
    // Someone alone in a team mode still gets full teams, because the game ends a match with an empty team.
    expect(line('map=mp_nuked&gametype=tdm&bots=0')).toBe('Nuketown, Team Deathmatch, 6 against 6 with bots');
    expect(botTeams({ bots: 0, players: 1, gametype: 'tdm' })).toEqual({ friends: 6, enemies: 6, people: 1 });
  });

  it('loads the map last, after ranked play is on', () => {
    const lines = hostCommands(params('mode=mp&match=host&map=mp_villa&gametype=dom&bots=3&bot_difficulty=hard'));
    expect(lines.at(-1)).toBe('map mp_villa');
    expect(lines).toContain('set xblive_basictraining 1');
    expect(lines).toContain('set bot_difficulty hard');
  });

  it('answers the team menu a few times, half a second apart, and again the next time it opens', async () => {
    const game = fakeGame({ states: [10] });
    let step = 0;
    game.teamMenu = () => { step += 1; return step === 20 ? '' : 'cmd mr 5 9 autoassign'; };
    const at = [];
    const { ran } = game;
    const push = ran.push.bind(ran);
    ran.push = (line) => { if (line.startsWith('cmd mr')) at.push(step); return push(line); };
    await runMatch(game, params('mode=mp&match=join'), { progress: await openProgress({ storage: memoryStorage() }), sleep: async () => {}, running: forChecks(3) });
    expect(at).toEqual([1, 3, 5, 7, 9, 11, 21, 23, 25, 27, 29, 31]);
  });

  it('restores saved progress, then saves it again when the game changes it', async () => {
    const storage = memoryStorage();
    writeProgress(storage, Uint8Array.from([1, 2, 200, 4]));
    const game = fakeGame();
    const sleep = vi.fn(async () => { if (game.version === 1) { game.block[2] = 201; game.version = 2; } });
    await runMatch(game, params('mode=mp&match=host'), { progress: await openProgress({ storage }), sleep, running: forChecks(1) });
    expect([...readProgress(storage)]).toEqual([1, 2, 201, 4]);
  });

  it('ignores saved progress of the wrong size', async () => {
    const storage = memoryStorage();
    writeProgress(storage, Uint8Array.from([9, 9]));
    const game = fakeGame();
    await runMatch(game, params('mode=mp&match=host'), { progress: await openProgress({ storage }), sleep: async () => {}, running: forChecks(0) });
    expect(game.block).toEqual([0, 0, 0, 0]);
  });

  it('looks for the host again until the guest is in, and once more after the match', async () => {
    const options = { progress: await openProgress({ storage: memoryStorage() }), sleep: async () => {} };
    const waiting = fakeGame({ states: [0] });
    await runMatch(waiting, params('mode=mp&match=join'), { ...options, running: forChecks(6) });
    expect(waiting.joins).toBe(3);
    expect(waiting.ran.some((line) => line.startsWith('map '))).toBe(false);

    const said = [];
    const joined = fakeGame({ states: [5, 10, 10, 10, 0] });
    await runMatch(joined, params('mode=mp&match=join'), { ...options, say: (text) => said.push(text), running: forChecks(7) });
    expect(joined.joins).toBe(2);
    expect(said).toEqual(['looking for the host', 'in the match', 'looking for the next match']);
  });

  it('gives a stalled first Multiplayer frame a minute, then notices a lost host sooner', async () => {
    const options = { progress: await openProgress({ storage: memoryStorage() }), sleep: async () => {}, running: forChecks(14) };
    const stalled = Object.assign(fakeGame({ states: [10] }), { _rex_webgpu_presented_frames: () => 40 });
    await runMatch(stalled, params('mode=mp&match=join'), options);
    expect(stalled.ran).toContain('set cl_timeout 60');
    expect(stalled.ran).not.toContain('set cl_timeout 10');

    let drawn = 0;
    const smooth = Object.assign(fakeGame({ states: [10] }), { _rex_webgpu_presented_frames: () => (drawn += 90) });
    await runMatch(smooth, params('mode=mp&match=join'), { ...options, running: forChecks(14) });
    expect(smooth.ran.filter((line) => line === 'set cl_timeout 10')).toHaveLength(1);
  });

  it('starts the next match after a break, but leaves a slow first load alone', async () => {
    const options = { progress: await openProgress({ storage: memoryStorage() }), sleep: async () => {} };
    const starts = (game) => game.ran.filter((line) => line.startsWith('map ')).length;
    const loading = fakeGame({ states: [0] });
    await runMatch(loading, params('mode=mp&match=host'), { ...options, running: forChecks(40) });
    expect(starts(loading)).toBe(1);

    const played = fakeGame({ states: [10, 10, 0] });
    await runMatch(played, params('mode=mp&match=host'), { ...options, running: forChecks(11) });
    expect(starts(played)).toBe(1);
    const again = fakeGame({ states: [10, 10, 0] });
    await runMatch(again, params('mode=mp&match=host'), { ...options, running: forChecks(12) });
    expect(starts(again)).toBe(2);
  });

  describe('without bots', () => {
    const WAITING = 'Waiting for your friend to load. Press Enter to start without them.';
    const counts = (game, start) => game.ran.filter((line) => line.startsWith(start)).length;

    async function wait(query, { people, loading = 0, states = [6, 10], checks, enterAt = 0 }) {
      const game = fakeGame({ size: 1, states: [...states] });
      let check = 0;
      let entered = false;
      const here = () => (Array.isArray(people) ? people[Math.min(check, people.length) - 1] : people);
      game.board = () => ({ seats: [...Array.from({ length: here() }, () => ({ team: 1 })), ...Array.from({ length: loading }, () => ({ team: 0 }))], scores: {} });
      const said = [];
      const results = { start: vi.fn(() => ({ end: async () => {} })) };
      const after = { ...fakePanel(), skipped: () => true };
      await runMatch(game, params(`mode=mp&match=host&map=mp_nuked&${query}`), {
        progress: await openProgress({ storage: memoryStorage() }), results, after, sleep: async () => {},
        startKey: { clear: () => { entered = false; }, pressed: () => entered },
        say: (text) => said.push(text),
        running: () => { check += 1; if (check === enterAt) entered = true; return check <= checks; },
      });
      return { game, said, results };
    }

    it('keeps the host in the countdown until the friend is in, then restarts it for both', async () => {
      const { game, said, results } = await wait('gametype=tdm&bots=0&players=2', { people: [...stretch(40, 1), 2], checks: 45 });
      expect(game.ran.indexOf('set scr_tdm_game_prematchperiod 420')).toBeLessThan(game.ran.indexOf('map mp_nuked'));
      expect(game.ran.lastIndexOf('set scr_tdm_game_prematchperiod 15')).toBeGreaterThan(game.ran.indexOf('map mp_nuked'));
      expect(game.ran.at(-1)).toBe('fast_restart');
      expect(said).toEqual(['Nuketown, Team Deathmatch, no bots', WAITING, 'in the match']);
      expect(results.start).toHaveBeenCalledTimes(1);
      expect(counts(game, 'map ')).toBe(1);
    });

    it('gives someone whose friend never comes full teams of bots, by Enter or after 5 minutes', async () => {
      for (const options of [{ checks: 110 }, { checks: 9, enterAt: 6 }]) {
        const { game, said } = await wait('gametype=tdm&bots=0&players=2', { people: 1, ...options });
        expect(said.slice(0, 3)).toEqual(['Nuketown, Team Deathmatch, no bots', WAITING, 'Nuketown, Team Deathmatch, 6 against 6 with bots']);
        expect(counts(game, 'map mp_nuked')).toBe(2);
        expect(game.ran.lastIndexOf('set bot_friends 6')).toBeGreaterThan(game.ran.indexOf('map mp_nuked'));
        expect(game.ran.lastIndexOf('set scr_tdm_game_prematchperiod 15')).toBeGreaterThan(game.ran.lastIndexOf('set scr_tdm_game_prematchperiod 420'));
        expect(game.ran).not.toContain('fast_restart');
      }
      const early = await wait('gametype=tdm&bots=0&players=2', { people: 1, loading: 1, checks: 99 });
      expect(counts(early.game, 'map ')).toBe(1);
    });

    it('keeps the wait out of everyone\'s record, and the match that follows in it', async () => {
      const rankedAt = (ran, line) => {
        const before = ran.slice(0, ran.lastIndexOf(line));
        const last = (name) => before.findLast((text) => text.startsWith(`set ${name} `))?.at(-1);
        return last('xblive_basictraining') === '1' && last('xblive_privatematch') === '0';
      };
      const met = await wait('gametype=tdm&bots=0&players=2', { people: [1, 1, 2], checks: 6 });
      expect(rankedAt(met.game.ran, 'map mp_nuked')).toBe(false);
      const afterMap = met.game.ran.slice(met.game.ran.indexOf('map mp_nuked') + 1);
      expect(afterMap.slice(0, 3)).toEqual(['set onlinegame 1', 'set xblive_privatematch 0', 'set xblive_basictraining 1']);
      expect(rankedAt(met.game.ran, 'fast_restart')).toBe(true);
      const alone = await wait('gametype=tdm&bots=0&players=2', { people: 1, checks: 9, enterAt: 6 });
      expect(counts(alone.game, 'map mp_nuked')).toBe(2);
      expect(rankedAt(alone.game.ran, 'map mp_nuked')).toBe(true);
    });

    it('lets the game balance friends, and leaves teams with bots to the usual rules', async () => {
      const kept = async (query, options) => (await wait(query, { people: 1, checks: 6, ...options })).game.keepsTeams;
      expect(await kept('gametype=tdm&bots=0&players=2')).toBe(false);
      expect(await kept('gametype=tdm&bots=0&players=2', { checks: 9, enterAt: 6 })).toBe(true);
      expect(await kept('gametype=tdm&bots=4&players=2')).toBe(true);
      expect(await kept('gametype=dm&bots=0&players=2')).toBe(true);
    });

    it('starts with the friends who are there when one is missing', async () => {
      const three = await wait('gametype=tdm&bots=0&players=3', { people: [1, 1, 1, 2], checks: 12, enterAt: 9 });
      expect(three.said).toContain('Waiting for 2 friends to load. Press Enter to start without them.');
      expect(three.said.slice(-2)).toEqual([WAITING, 'in the match']);
      expect(counts(three.game, 'fast_restart')).toBe(1);
    });

    it('never waits with bots, alone or in Free-for-All, where nobody forfeits', async () => {
      for (const query of ['gametype=tdm&bots=4&players=2', 'gametype=tdm&bots=0&players=1', 'gametype=dm&bots=0&players=2']) {
        const { game, said } = await wait(query, { people: 1, checks: 6 });
        expect(game.ran.some((line) => /prematchperiod|fast_restart/.test(line))).toBe(false);
        expect(said.at(-1)).toBe('in the match');
      }
    });

    it('waits again for everyone who played, and keeps the last match out of a wait that is cut short', async () => {
      const { game, results } = await wait('gametype=tdm&bots=0&players=2', { people: 3, states: [10, 10, 10, 0, 10, 0], checks: 7 });
      expect(counts(game, 'set scr_tdm_game_prematchperiod 420')).toBeGreaterThan(1);
      expect(game.ran).toContain('set party_playerCount 3');
      expect(results.start.mock.calls.length).toBeGreaterThan(1);
    });
  });

  function fakePanel() {
    const panel = { seen: [], skip: false };
    return Object.assign(panel, {
      open: (seconds) => panel.seen.push(['open', seconds]),
      show: (before, after) => panel.seen.push(['show', before && [...before], after && [...after]]),
      close: () => { panel.skip = false; panel.seen.push(['close']); },
      skipped: () => panel.skip,
    });
  }

  it('shows the match between rounds, updates it when the game saves late, and starts early on request', async () => {
    const starts = (game) => game.ran.filter((line) => line.startsWith('map ')).length;
    const game = fakeGame({ size: 1, states: [10, 0, 0, 0] });
    const after = fakePanel();
    let check = 0;
    const running = () => {
      check += 1;
      if (check === 3) { game.block[0] = 7; game.version += 1; }
      if (check === 4) after.skip = true;
      return check <= 4;
    };
    const progress = await openProgress({ storage: memoryStorage() });
    await runMatch(game, params('mode=mp&match=host'), { progress, after, sleep: async () => {}, running });
    expect(after.seen).toEqual([['close'], ['show', [0], [0]], ['open', 30], ['show', [0], [7]], ['close']]);
    expect(starts(game)).toBe(2);

    const guest = fakeGame({ size: 1, states: [10, 0] });
    const waiting = fakePanel();
    await runMatch(guest, params('mode=mp&match=join'), { progress: await openProgress({ storage: memoryStorage() }), after: waiting, sleep: async () => {}, running: forChecks(8) });
    expect(waiting.seen).toEqual([['close'], ['show', [0], [0]], ['open', null]]);
  });

  it('saves each match once, and again when the game saves its numbers late', async () => {
    const start = [...savedBytes(savedGame({ kills: 4, deaths: 3, wins: 2, xp: 100 }))];
    const end = [...savedBytes(savedGame({ kills: 9, deaths: 5, wins: 3, xp: 700, matchStreak: 3 }))];
    const game = fakeGame({ size: start.length, states: [10, 0, 0, 10, 0] });
    game.block.splice(0, start.length, ...start);
    const ends = [];
    const results = { start: vi.fn(() => { const id = results.start.mock.calls.length; return { end: async (facts) => { ends.push([id, facts]); } }; }) };
    const after = fakePanel();
    let check = 0;
    const running = () => {
      check += 1;
      if (check === 3) { game.block.splice(0, end.length, ...end); game.version += 1; after.skip = true; }
      return check <= 5;
    };
    await runMatch(game, params('mode=mp&match=host'), { progress: await openProgress({ storage: memoryStorage() }), after, results, sleep: async () => {}, running });
    expect(results.start).toHaveBeenCalledTimes(2);
    expect(ends).toEqual([[1, { result: 'won', kills: 5, deaths: 2, extras: { streak: 3, xp: 600 } }]]);
  });

  it('knows an older copy of the game cannot do this', () => {
    const match = params('mode=mp&match=host');
    expect(supportsMatches({}, match)).toBe(false);
    expect(supportsMatches(fakeGame(), match)).toBe(true);
    const older = { _rex_bo1_cmd_char() {} };
    expect(supportsMatches(older, params('mode=zm&match=host&players=1'))).toBe(true);
    expect(supportsMatches(older, params('mode=zm&match=host&players=2'))).toBe(false);
  });

  function fakeAccount() {
    const account = { rev: 0, files: {} };
    const request = vi.fn(async ({ method, body }) => {
      if (method !== 'PUT') return Response.json({ user_key: 'abc', ...account });
      const sent = JSON.parse(body);
      if (sent.base_rev !== account.rev) return Response.json({ error: 'conflict' }, { status: 409 });
      account.rev += 1;
      account.files = sent.files;
      return Response.json({ rev: account.rev });
    });
    return { account, request };
  }

  it('carries rank to another device through the account, and back', async () => {
    const { request } = fakeAccount();
    const [home, laptop] = [memoryStorage(), memoryStorage()];
    const open = (storage) => openProgress({ storage, token: 'wp.x', request });

    const first = await open(home);
    first.write(Uint8Array.from([1]));
    await first.upload();
    const second = await open(laptop);
    expect([...second.read()]).toEqual([1]);
    second.write(Uint8Array.from([2]));
    await second.upload();
    expect([...(await open(home)).read()]).toEqual([2]);
  });

  it('keeps browser progress that never reached the account, and uploads it later', async () => {
    const { account, request } = fakeAccount();
    const storage = memoryStorage();
    (await openProgress({ storage, token: 'wp.x', request })).write(Uint8Array.from([7]));
    const next = await openProgress({ storage, token: 'wp.x', request });
    expect([...next.read()]).toEqual([7]);
    await next.upload();
    expect(account.rev).toBe(1);
    await next.upload();
    expect(account.rev).toBe(1);
  });

  it('does not overwrite the account when two devices play at once', async () => {
    const { account, request } = fakeAccount();
    const say = vi.fn();
    const one = await openProgress({ storage: memoryStorage(), token: 'wp.x', request });
    const two = await openProgress({ storage: memoryStorage(), token: 'wp.x', request, say });
    one.write(Uint8Array.from([1]));
    two.write(Uint8Array.from([2]));
    await one.upload();
    await two.upload();
    expect(atob(account.files['save/progress.bin'])).toBe('\u0001');
    expect(say).toHaveBeenCalledOnce();
  });

  it('still plays when the account cannot be reached', async () => {
    const say = vi.fn();
    const progress = await openProgress({ storage: memoryStorage(), token: 'wp.x', say, request: async () => { throw new Error('offline'); } });
    progress.write(Uint8Array.from([3]));
    await progress.upload();
    expect([...progress.read()]).toEqual([3]);
    expect(say).toHaveBeenCalledOnce();
  });
});
