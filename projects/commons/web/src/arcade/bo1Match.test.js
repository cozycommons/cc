import { describe, expect, it, vi } from 'vitest';
import {
  botTeams, hostCommands, markIntroSeen, matchFromParams, matchLine, openProgress, readProgress, readSeenIntros, runMatch, supportsMatches, writeProgress, zombiesHostCommands,
} from '../../../backend/arcade/bo1_web/match.mjs';
import { readProgress as savedBytes } from '../../../backend/arcade/bo1_web/progress.mjs';
import { savedGame } from './bo1SavedGame.fixture.js';

// A save is about 39,000 bytes. When every byte is identical, skip Vitest's slow item-by-item check; anything else still
// goes through it.
expect.addEqualityTesters([(a, b) => (
  a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((byte, i) => byte === b[i]) ? true : undefined
)]);

const params = (text) => matchFromParams(new URLSearchParams(text));

function memoryStorage() {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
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

const RULE = /^set (mutator_\w+|zombie_unlock_all) /;
const withoutRules = (game) => game.ran.filter((line) => !RULE.test(line));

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
    expect(withoutRules(game)).toEqual(['map zombie_moon']);
    expect(game.ran.slice(0, 6)).toEqual([
      'set mutator_quickStart 0', 'set mutator_headshotsOnly 0', 'set mutator_noPowerups 0',
      'set mutator_doubleMoney 0', 'set mutator_susceptible 0', 'set zombie_unlock_all 0',
    ]);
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
      _rex_bo1_join_searching: () => 1,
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

  it('does not search again while the host it found is still answering', async () => {
    const play = async (answerAt) => {
      let time = 0;
      let searching = false;
      const joins = [];
      const game = fakeRoom([{}]);
      Object.assign(game, {
        _rex_bo1_party_count: () => (time >= answerAt ? 2 : 0),
        _rex_bo1_join_searching: () => Number(searching),
        _rex_bo1_join_begin: () => { joins.push(time); searching = true; },
      });
      await runMatch(game, params('mode=zm&match=join&players=2'), {
        sleep: async () => { time += 1; if (time === 22) searching = false; },
        running: () => time < 90,
      });
      return joins;
    };
    expect(await play(27)).toEqual([3]);
    expect(await play(80)).toEqual([3, 43, 63]);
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

  it('closes the notice of a refused join and waits for the menus before it tries again', async () => {
    let text = '';
    let time = 0;
    let menusAt = 0;
    let party = 0;
    const joins = [];
    const said = [];
    const game = fakeRoom([{}]);
    Object.assign(game, {
      _rex_bo1_client_state: () => (time < menusAt ? 0 : 10),
      _rex_bo1_in_menus: () => (time < menusAt ? 0 : 1),
      _rex_bo1_party_count: () => party,
      _rex_bo1_dvar_query: () => (game.typed() === 'com_errorMessage' ? text.length : 0),
      _rex_bo1_dvar_char: (i) => text.charCodeAt(i),
      _rex_bo1_join_begin: () => { joins.push({ time, text, inMenus: time >= menusAt }); },
    });
    await runMatch(game, params('mode=zm&match=join&players=2'), {
      say: (line) => said.push(line),
      sleep: async () => {
        time += 1;
        if (joins.length === 1 && time === joins[0].time + 9) { text = 'The game is already running'; menusAt = Infinity; }
        if (menusAt === Infinity && game.ran.includes('set com_errorMessage ""')) { text = ''; menusAt = time + 8; }
        if (joins.length === 2 && time === joins[1].time + 4) party = 2;
      },
      running: () => time < 60,
    });
    expect(joins).toHaveLength(2);
    expect(joins[1]).toMatchObject({ text: '', inMenus: true });
    expect(joins[1].time).toBeLessThan(joins[0].time + 9 + 16);
    expect(said.slice(0, 4)).toEqual([
      'looking for the host', 'no open game yet. You join as soon as the host opens one',
      'looking for the host', 'in the room, waiting for the host to start',
    ]);
  });

  it('does not start the host\'s map on top of an error notice', async () => {
    let text = '';
    let time = 0;
    const starts = [];
    const game = fakeRoom([{ party: 1 }]);
    Object.assign(game, {
      _rex_bo1_party_count: () => 1,
      _rex_bo1_late_join: () => 1,
      _rex_bo1_dvar_query: () => (game.typed() === 'com_errorMessage' ? text.length : 0),
      _rex_bo1_dvar_char: (i) => text.charCodeAt(i),
    });
    const starting = () => game.ran.filter((line) => line === 'xpartygo').length;
    await runMatch(game, params('mode=zm&match=host&players=2'), {
      sleep: async () => {
        time += 1;
        if (starting() > starts.length) starts.push({ time, text });
        if (time === 30) text = 'Server Disconnected';
        if (time > 30 && game.ran.includes('set com_errorMessage ""')) text = '';
      },
      running: () => time < 120,
    });
    expect(starts[0].text).toBe('');
    expect(starts[0].time).toBeGreaterThan(30 + 60);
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
    expect(withoutRules(game)).toEqual(['map zombie_moon', 'fast_restart']);
    expect(game.ran.filter((line) => line === 'set mutator_quickStart 0')).toHaveLength(2);
    expect(said).toEqual(['starting your map', 'in the game', 'starting a new game', 'in the game']);
    expect(score.seen).toEqual([['hold', true], ['hold', true], ['hold', true], ['hold', false]]);
  });

  it('counts a solo game as left once the menus are up, and Play again works from there', async () => {
    let left = false;
    const score = fakeScore({ leave() { left = true; }, showing: () => left, pressed: () => left, close() { left = false; } });
    const { game } = await playScored('match=host&players=1&map=zombie_moon', [...stretch(3, { menus: 0 }), ...stretch(5, {}), ...stretch(6, { menus: 0 })], score);
    expect(withoutRules(game)).toEqual(['map zombie_moon', 'map zombie_moon']);
    expect(score.seen).toEqual([]);
  });

  it('skips the solo opening film for returning players once on the target map, and leaves first visits untouched', async () => {
    const storage = memoryStorage();
    const runSolo = async (query, steps, build = {}) => {
      const game = Object.assign(fakeRoom(steps), build);
      let mapname = 'frontend';
      let left = steps.length;
      let stepIndex = 0;
      const sleeps = [];
      let presses = 0;
      Object.assign(game, {
        _rex_bo1_dvar_query: () => (game.typed() === 'mapname' ? mapname.length : 0),
        _rex_bo1_dvar_char: (i) => mapname.charCodeAt(i),
      });
      await runMatch(game, params(`mode=zm&match=host&players=1&${query}`), {
        storage,
        pressSkip: async () => { presses += 1; },
        sleep: async (ms) => {
          sleeps.push(ms);
          left -= 1;
          stepIndex += 1;
          if (stepIndex >= 2) mapname = 'zombie_pentagon';
          game.next();
        },
        running: () => left > 0,
      });
      return { presses, sleeps };
    };

    const loadSteps = [
      ...stretch(2, { state: 0, menus: 0 }),
      ...stretch(4, { state: 6, menus: 0 }),
      ...stretch(3, { state: 10, menus: 0 }),
    ];

    // First visit: does not skip, polls at 250ms while loading then 1000ms in game, records map seen.
    const first = await runSolo('map=zombie_pentagon', loadSteps);
    expect(first.presses).toBe(0);
    expect(first.sleeps.slice(0, 8)).toEqual([250, 250, 250, 250, 250, 250, 250, 1000]);
    expect(readSeenIntros(storage).has('zombie_pentagon')).toBe(true);

    // Returning visit: skips only after mapname switches to zombie_pentagon, stops immediately when inGame.
    const returning = await runSolo('map=zombie_pentagon', loadSteps);
    expect(returning.presses).toBe(2);

    // A build that cannot say whether it is in the menus must not get Space pressed for the whole game.
    const older = await runSolo('map=zombie_pentagon', loadSteps, { _rex_bo1_in_menus: undefined });
    expect(older.presses).toBe(0);

    // Explicit opt-out (?skip_intro=0) lets a returning player watch the film again.
    const rewatch = await runSolo('map=zombie_pentagon&skip_intro=0', loadSteps);
    expect(rewatch.presses).toBe(0);

    // Explicit opt-in (?skip_intro=1) skips even before localStorage has seen the map.
    const forced = await runSolo('map=zombie_theater&skip_intro=1', [
      ...stretch(2, { state: 0, menus: 0 }),
      ...stretch(4, { state: 6, menus: 0 }),
      ...stretch(2, { state: 10, menus: 0 }),
    ]);
    // mapname mock switches to zombie_pentagon, never zombie_theater, so no premature skip fires.
    expect(forced.presses).toBe(0);
    markIntroSeen(storage, 'zombie_theater');
    expect(readSeenIntros(storage).has('zombie_theater')).toBe(true);
  });

  describe('a solo game that is carried on', () => {
    const LINE = 'v2|zombie_theater|5|3250|mp40_zm:32:160,m1911_zm:8:32|0|frag_grenade_zm:3|-|specialty_armorvest|0|1|0,2|1|start_chest|7:1|5500';
    const KEY = 'cozy-bo1-solo-run:zombie_theater';
    const solo = (resume, storage, extra = {}) => matchFromParams(new URLSearchParams({ mode: 'zm', match: 'host', players: '1', map: 'zombie_theater', ...(resume && { resume }), ...extra }), storage);
    const play = async (match, storage, lines, score = fakeScore()) => {
      const game = fakeRoom(stretch(lines.length, { state: 10, menus: 0 }));
      let at = -1;
      const dvar = () => (game.typed() === 'bo1zm_snap' ? lines[Math.max(0, at)] : '');
      let text = '';
      Object.assign(game, { _rex_bo1_dvar_query: () => (text = dvar()).length, _rex_bo1_dvar_char: (i) => text.charCodeAt(i) });
      const kept = [];
      await runMatch(game, match, { score, storage, sleep: async () => { if (at >= 0) kept.push(storage.getItem(KEY)); at += 1; game.next(); }, running: () => at < lines.length - 1 });
      return { game, kept: [...kept, storage.getItem(KEY)] };
    };

    it('starts again from the line in the address or the one this browser kept, and only from a line for this map', async () => {
      const storage = memoryStorage();
      expect(solo(LINE, storage)).toEqual({ solo: true, map: 'zombie_theater', keepsRun: true, resume: LINE });
      expect(solo('1', storage)).toEqual({ solo: true, map: 'zombie_theater', keepsRun: true, resume: '' });
      storage.setItem(KEY, LINE);
      expect(solo('1', storage).resume).toBe(LINE);
      expect(solo('1', { getItem() { throw new Error('private window'); } }).resume).toBe('');
      expect(solo('', storage)).toEqual({ solo: true, map: 'zombie_theater' });
      expect(solo(LINE, storage, { rules: 'freeDoors' }).resume).toBeUndefined();
      expect(solo(LINE, storage, { map: 'zombie_moon' })).toEqual({ solo: true, map: 'zombie_moon' });
      for (const bad of [
        LINE.replace('v2', 'v1').split('|').slice(0, -1).join('|'), LINE.replace('|5|', '|0|'),
        LINE.slice(0, LINE.lastIndexOf('|')), LINE.replace('|5500', '|2500'), LINE.replace('|5500', '|'),
        'v2|zombie_theater|5|1', `${LINE};quit`, `${LINE} x`, `${LINE}"`, `${LINE}\nquit`, LINE + '0'.repeat(900),
      ]) expect(solo(bad, storage)).toEqual({ solo: true, map: 'zombie_theater' });

      const { game } = await play(solo(LINE, storage), storage, ['', '']);
      expect(withoutRules(game)).toEqual([`set bo1zm_resume ${LINE}`, 'map zombie_theater']);
    });

    it('keeps each new line, holds on to the old one until then, and forgets a finished game', async () => {
      const next = LINE.replace('|5|', '|6|');
      const storage = memoryStorage();
      storage.setItem(KEY, LINE);
      const { kept } = await play(solo('1', storage), storage, ['', '', next, next, 'v2|broken', '']);
      expect(kept).toEqual([LINE, LINE, next, next, next, null]);

      let checks = 0;
      const over = fakeScore({ check() { checks += 1; }, showing: () => checks > 3 });
      expect((await play(solo('1', storage), storage, Array(6).fill(next), over)).kept.slice(-2)).toEqual([null, null]);

      const untouched = memoryStorage();
      await play(solo('', untouched), untouched, [LINE, LINE, LINE]);
      expect(untouched.getItem(KEY)).toBe(null);
    });
  });

  const coop = [...stretch(5, { party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 }), ...stretch(8, { party: 2 }), ...stretch(3, { state: 10, menus: 0, party: 2 })];
  describe('a solo map that does not load', () => {
    async function load(steps, { dvars = () => ({}), limit = steps.length, thawing } = {}) {
      const game = fakeRoom(steps);
      let text = '';
      let at = 0;
      Object.assign(game, {
        _rex_bo1_dvar_query: () => { text = dvars(at)[game.typed()] || ''; return text.length; },
        _rex_bo1_dvar_char: (i) => text.charCodeAt(i),
      });
      const ended = await runMatch(game, params('mode=zm&match=host&players=1&map=zombie_pentagon'), {
        sleep: async () => { at += 1; game.next(); }, running: () => at < limit, ...(thawing && { thawing }),
      });
      return { ended, at };
    }
    const loading = { state: 6, menus: 0 };

    it('ends with the notice the game shows, but not with one that was there before', async () => {
      const { ended } = await load(stretch(40, loading), { dvars: (at) => ({ com_errorMessage: at > 5 ? 'Disc read error' : '' }) });
      expect(ended.problem).toBe('The game could not load this map: Disc read error');
      expect((await load(stretch(40, loading), { dvars: () => ({ com_errorMessage: 'old' }) })).ended).toBeUndefined();
    });

    it('ends when the game goes back to its menus, but not when the menus come first', async () => {
      const dvars = (at) => ({ mapname: at < 8 ? 'frontend' : 'zombie_pentagon' });
      const back = await load([...stretch(8, {}), ...stretch(5, loading), ...stretch(20, {})], { dvars });
      expect(back.ended.problem).toBe('The game could not load this map.');
      expect(back.at).toBeGreaterThan(13);
      const fine = await load([...stretch(8, {}), ...stretch(5, loading), ...stretch(20, { menus: 0 })], { dvars });
      expect(fine.ended).toBeUndefined();
    });

    it('ends after five minutes, unless Fridge is still thawing files', async () => {
      const { ended, at } = await load([loading], { limit: 3000 });
      expect(ended.problem).toMatch(/takes too long to load/);
      expect(at).toBe(1200);
      expect((await load([loading], { limit: 3000, thawing: () => true })).ended).toBeUndefined();
    });
  });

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

  it('starts the next co-op game in place when the host presses Play again on the final scores, once per press', async () => {
    let checks = 0;
    let showing = false;
    const score = fakeScore({
      check() { checks += 1; if (checks === 3) showing = true; if (checks === 8) showing = false; if (checks === 11) showing = true; },
      showing: () => showing, pressed: () => showing, close() {},
    });
    const steps = [...stretch(5, { party: 2 }), ...stretch(16, { menus: 0, party: 2 })];
    const { game, said } = await playScored('match=host&players=2', steps, score);
    expect(game.ran.filter((line) => line === 'fast_restart')).toHaveLength(2);
    expect(said.filter((text) => ['in the game', 'starting a new game'].includes(text))).toEqual(['in the game', 'starting a new game', 'in the game', 'starting a new game']);
    checks = 0; showing = false;
    const guest = await playScored('match=join&players=2', steps, score);
    expect(guest.game.ran).not.toContain('fast_restart');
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

  it('sets custom Zombies rules before the map starts and again on Play again', async () => {
    const customSolo = params('mode=zm&match=host&players=1&map=zombie_theater&rules=round5,freeDoors');
    expect(customSolo).toEqual({ solo: true, map: 'zombie_theater', rules: ['round5', 'freeDoors'] });
    const game = fakeRoom(stretch(20, { state: 10, menus: 0 }));
    let checks = 0;
    let showing = false;
    let pressed = false;
    const score = fakeScore({
      check() { checks += 1; if (checks === 3) showing = true; if (checks === 5) pressed = true; },
      showing: () => showing, pressed: () => pressed, close() { showing = pressed = false; },
    });
    let left = 20;
    await runMatch(game, customSolo, { score, sleep: async () => { left -= 1; game.next(); }, running: () => left > 0 });
    expect(game.ran.indexOf('set mutator_quickStart 1')).toBeLessThan(game.ran.indexOf('map zombie_theater'));
    expect(game.ran.indexOf('set zombie_unlock_all 1')).toBeLessThan(game.ran.indexOf('map zombie_theater'));
    expect(game.ran.filter((line) => line === 'set mutator_quickStart 1')).toHaveLength(2);
    expect(game.ran.filter((line) => line === 'set mutator_headshotsOnly 0')).toHaveLength(2);

  });

  it('turns every custom rule off before a game with friends, for the host and for a friend', async () => {
    expect(params('mode=zm&match=host&players=2&map=zombie_theater&rules=headshotsOnly')).not.toHaveProperty('rules');
    const host = await playScored('match=host&players=2&map=zombie_theater&rules=headshotsOnly', coop, fakeScore());
    expect(host.game.ran.filter((line) => RULE.test(line))).toHaveLength(6);
    expect(host.game.ran.indexOf('set mutator_headshotsOnly 0')).toBeLessThan(host.game.ran.indexOf('xpartygo'));
    const guest = await playScored('match=join&players=2&map=zombie_theater', [
      ...stretch(5, { party: 2 }), ...stretch(3, { menus: 0, party: 2 }),
    ], fakeScore());
    expect(guest.game.ran.filter((line) => RULE.test(line))).toEqual(host.game.ran.filter((line) => RULE.test(line)));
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
    expect(botTeams({ bots: 9, players: 1, gametype: 'tdm' })).toEqual({ friends: 5, enemies: 5 });
    expect(botTeams({ bots: 7, players: 2, gametype: 'tdm' })).toEqual({ friends: 5, enemies: 4 });
    expect(botTeams({ bots: 2, players: 4, gametype: 'dom' })).toEqual({ friends: 4, enemies: 2 });
    expect(botTeams({ bots: 5, players: 1, gametype: 'dm' })).toEqual({ friends: 0, enemies: 5 });
    expect(botTeams({ bots: 0, players: 3, gametype: 'tdm' })).toEqual({ friends: 0, enemies: 0 });
  });

  it('says which map, mode and bots a match has in the words players know', () => {
    const line = (query) => matchLine(params(`mode=mp&match=host&${query}`));
    expect(line('map=mp_nuked&gametype=tdm&bots=5')).toBe('Nuketown, Team Deathmatch, 5 bots');
    expect(line('map=mp_duga&gametype=dm&bots=3')).toBe('Grid, Free-for-All, 3 bots');
    expect(line('map=mp_villa&gametype=dom&bots=1&players=2')).toBe('Villa, Domination, 1 bot');
    expect(line('map=mp_nuked&gametype=tdm&bots=0')).toBe('Nuketown, Team Deathmatch, no bots');
  });

  it('loads the map last, after ranked play is on', () => {
    const lines = hostCommands(params('mode=mp&match=host&map=mp_villa&gametype=dom&bots=3&bot_difficulty=hard'));
    expect(lines.at(-1)).toBe('map mp_villa');
    expect(lines).toContain('set xblive_basictraining 1');
    expect(lines).toContain('set bot_difficulty hard');
  });

  it('restores saved progress, then saves it again when the game changes it', async () => {
    const [before, after] = [{ xp: 100 }, { xp: 700 }].map((values) => savedBytes(savedGame(values)));
    const storage = memoryStorage();
    writeProgress(storage, before);
    const game = fakeGame({ size: before.length });
    let loaded = null;
    const sleep = vi.fn(async () => { if (game.version === 1) { loaded = Uint8Array.from(game.block); after.forEach((byte, i) => { game.block[i] = byte; }); game.version = 2; } });
    await runMatch(game, params('mode=mp&match=host'), { progress: await openProgress({ storage }), sleep, running: forChecks(1) });
    expect(loaded).toEqual(before);
    expect(readProgress(storage)).toEqual(after);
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

  function fakePanel() {
    const panel = { seen: [], skip: false };
    return Object.assign(panel, {
      open: (seconds) => panel.seen.push(['open', seconds]),
      about: [],
      show: (before, after, about) => { panel.about.push(about); panel.seen.push(['show', before && [...before], after && [...after]]); },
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

  describe('when the host leaves a finished match', () => {
    const [base, client, updates] = [0x82900000, 0x82970000, 0x82970000 + 36];
    const running = [...savedBytes(savedGame({ losses: 1, completed: 3 }))];
    const finished = [...savedBytes(savedGame({ losses: 1, completed: 4 }))];

    async function play({ kind = 'join', finishAt = 8, silentFrom = 20, seconds = 60, hiccup = [], state = () => 10 }) {
      const heap = new Uint8Array(1 << 20);
      const view = new DataView(heap.buffer);
      view.setUint32(0x82964ea0 - base, client);
      vi.stubGlobal('HEAPU8', heap);
      const game = Object.assign(fakeGame({ size: running.length }), {
        _rex_bo1_guest_ptr: (address) => address - base,
        _rex_bo1_client_state: () => (game.ran.includes('disconnect') ? 0 : state(now)),
      });
      const after = fakePanel();
      let now = 0;
      let leftAt = null;
      const sleep = async (ms) => {
        now += ms / 1000;
        const alive = now < silentFrom && !(now >= hiccup[0] && now < hiccup[1]);
        if (alive) view.setInt32(updates - base, Math.round(now * 1000));
        if (now === finishAt) { game.block.splice(0, finished.length, ...finished); game.version += 1; }
        if (leftAt === null && game.ran.includes('disconnect')) leftAt = now;
      };
      const storage = memoryStorage();
      writeProgress(storage, Uint8Array.from(running));
      await runMatch(game, params(`mode=mp&match=${kind}`), { progress: await openProgress({ storage }), after, sleep, running: () => now < seconds });
      vi.unstubAllGlobals();
      return { leaves: game.ran.filter((line) => line === 'disconnect').length, leftAt, seen: after.seen.map(([what]) => what) };
    }

    it('takes the friend straight to the results, once', async () => {
      const { leaves, leftAt, seen } = await play({ silentFrom: 20, seconds: 27 });
      expect(leaves).toBe(1);
      expect(leftAt).toBeGreaterThan(21);
      expect(leftAt).toBeLessThan(23);
      expect(seen).toContain('open');
    });

    it('stays while the host still sends, and through a short hiccup', async () => {
      expect((await play({ silentFrom: Infinity })).leaves).toBe(0);
      expect((await play({ silentFrom: Infinity, hiccup: [20, 21.5] })).leaves).toBe(0);
    });

    async function leave({ silent = false, counted = false }) {
      const heap = new Uint8Array(1 << 20);
      const view = new DataView(heap.buffer);
      view.setUint32(0x82964ea0 - base, client);
      vi.stubGlobal('HEAPU8', heap);
      const from = savedBytes(savedGame({ losses: counted ? 1 : 0, completed: 3 }));
      const lost = [...savedBytes(savedGame({ losses: 1, completed: 3, kills: 2 }))];
      let now = 0;
      const game = Object.assign(fakeGame({ size: from.length }), {
        _rex_bo1_guest_ptr: (address) => address - base,
        _rex_bo1_client_state: () => (now > 20 ? 0 : 10),
      });
      const storage = memoryStorage();
      writeProgress(storage, from);
      const after = fakePanel();
      const ends = [];
      const sleep = async (ms) => {
        now += ms / 1000;
        if (now < 12 || !silent) view.setInt32(updates - base, Math.round(now * 1000));
        if (now === 8) { game.block.splice(0, lost.length, ...lost); game.version += 1; }
      };
      await runMatch(game, params('mode=mp&match=join'), {
        progress: await openProgress({ storage }), after, sleep, running: () => now < 26,
        results: { start: () => ({ end: async (facts) => { ends.push(facts); } }) },
      });
      vi.unstubAllGlobals();
      return { dropped: after.about[0].dropped, ends };
    }

    it.each([[true], [false]])('saves no defeat when the host goes silent in a running match (loss counted before the first look: %s)', async (counted) => {
      const { dropped, ends } = await leave({ silent: true, counted });
      expect(dropped).toBe(true);
      expect(ends).toEqual([{ kills: 2, deaths: 0, extras: { streak: 0, xp: 0 } }]);
    });

    it('still counts the loss of a friend who leaves by themselves', async () => {
      const { dropped, ends } = await leave({});
      expect(dropped).toBe(false);
      expect(ends).toMatchObject([{ result: 'lost', kills: 2 }]);
    });

    it('stays in the next match when it stands still for a few seconds', async () => {
      const state = (now) => {
        if (now < 20) return 10;
        if (now < 32) return 0;
        return now < 41 ? 6 : 10;
      };
      const { leaves, seen } = await play({ silentFrom: Infinity, hiccup: [50, 54], state });
      expect(seen.filter((what) => what === 'open')).toHaveLength(1);
      expect(leaves).toBe(0);
    });

    it('leaves a dropped connection in a running match to the game', async () => {
      expect((await play({ finishAt: Infinity })).leaves).toBe(0);
    });

    it('takes no defeat from a host who left halfway, and still takes one from a player who quit', async () => {
      const start = [...savedBytes(savedGame({ losses: 0, completed: 3, kills: 4 }))];
      const after = [...savedBytes(savedGame({ losses: 1, completed: 3, kills: 6 }))];
      const leave = async (notice) => {
        const game = fakeGame({ size: start.length, states: [10, 10, 10, 0] });
        let step = 0;
        let asked = '';
        Object.assign(game, {
          _rex_bo1_dvar_query: () => { game.typed(); asked = step > 14 ? notice : ''; return asked.length; },
          _rex_bo1_dvar_char: (i) => asked.charCodeAt(i),
        });
        const storage = memoryStorage();
        writeProgress(storage, Uint8Array.from(start));
        const ends = [];
        const sleep = async () => { step += 1; if (step === 13) { game.block.splice(0, after.length, ...after); game.version += 1; } };
        await runMatch(game, params('mode=mp&match=join'), {
          progress: await openProgress({ storage }), after: fakePanel(), sleep, running: forChecks(5),
          results: { start: () => ({ end: async (facts) => { ends.push(facts); } }) },
        });
        return ends[0];
      };
      expect(await leave('Server Disconnected - Host has left the game')).toEqual({ kills: 2, deaths: 0, extras: { streak: 0, xp: 0 } });
      expect(await leave('Lost connection to host')).not.toHaveProperty('result');
      expect(await leave('')).toMatchObject({ result: 'lost', kills: 2 });
    });

    it('never makes the host leave', async () => {
      expect((await play({ kind: 'host' })).leaves).toBe(0);
    });
  });

  it('names the map and mode the host is really playing, once the game follows the host', async () => {
    const play = async (kind, typeAt) => {
      let checks = 0;
      let text = '';
      const game = fakeGame();
      Object.assign(game, {
        _rex_bo1_client_state: () => (checks < 3 || checks > 5 ? 0 : 10),
        _rex_bo1_dvar_query: () => { text = { mapname: 'mp_villa', g_gametype: typeAt(checks) }[game.typed()] || ''; return text.length; },
        _rex_bo1_dvar_char: (i) => text.charCodeAt(i),
      });
      const after = fakePanel();
      const start = vi.fn(() => null);
      await runMatch(game, params(`mode=mp&match=${kind}&map=mp_nuked&gametype=tdm`), {
        progress: await openProgress({ storage: memoryStorage() }), after, results: { start }, sleep: async () => {}, running: () => (checks += 1) < 8,
      });
      expect(after.about[0].gametype).toBe(start.mock.calls[0][0].gametype);
      return start.mock.calls[0][0];
    };
    expect(await play('join', (checks) => (checks < 3 ? 'sd' : 'dom'))).toEqual({ map: 'mp_villa', gametype: 'dom' });
    expect(await play('join', () => 'sd')).toEqual({ map: 'mp_villa', gametype: 'tdm' });
    expect(await play('host', () => 'dom')).toEqual({ map: 'mp_villa', gametype: 'dom' });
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

  const RANK_50 = 1262500;
  const save = (values) => savedBytes(savedGame({ wins: 5, losses: 4, ties: 1, completed: 10, xp: 5000, ...values }));
  const textOf = (bytes) => { const kept = memoryStorage(); writeProgress(kept, bytes, 'x'); return kept.getItem('x'); };
  async function session({ from = save(), account = fakeAccount(), storage = memoryStorage() } = {}) {
    if (from) Object.assign(account.account, { rev: 1, files: { 'save/progress.bin': textOf(from) } });
    const [say, report] = [vi.fn(), vi.fn()];
    const open = () => openProgress({ storage, token: 'wp.x', request: account.request, say, report });
    return { progress: await open(), open, say, report, storage, account: account.account, request: account.request, online: account.request.getMockImplementation() };
  }

  it('carries rank to another device through the account, and back', async () => {
    const account = fakeAccount();
    const home = await session({ from: null, account });
    home.progress.write(save());
    await home.progress.upload();
    const laptop = await session({ from: null, account });
    expect(laptop.progress.read()).toEqual(save());
    laptop.progress.write(save({ xp: 6000 }));
    await laptop.progress.upload();
    expect((await home.open()).read()).toEqual(save({ xp: 6000 }));
  });

  it('keeps browser progress that never reached the account, and uploads it later', async () => {
    const { progress, open, account } = await session({ from: null });
    progress.write(save());
    const next = await open();
    expect(next.read()).toEqual(save());
    await next.upload();
    expect(account.rev).toBe(1);
    await next.upload();
    expect(account.rev).toBe(1);
  });

  it('does not overwrite the account when two devices play at once', async () => {
    const account = fakeAccount();
    const [one, two] = [await session({ from: null, account }), await session({ from: null, account })];
    one.progress.write(save({ xp: 100 }));
    two.progress.write(save({ xp: 200 }));
    await one.progress.upload();
    await two.progress.upload();
    expect(savedBytes(account.account.files)).toEqual(save({ xp: 100 }));
    expect(two.say).toHaveBeenCalledOnce();
  });

  describe('with two tabs of one browser', () => {
    async function twoTabs() {
      const [account, storage] = [fakeAccount(), memoryStorage()];
      const [one, two] = [await session({ account, storage }), await session({ from: null, account, storage })];
      return { one, two, saved: () => savedBytes(account.account.files), next: async () => (await one.open()).read() };
    }

    it('keeps the save of the tab that saved first, in the browser and the account', async () => {
      const { one, two, saved, next } = await twoTabs();
      one.progress.write(save({ wins: 6, xp: 6000 }));
      await one.progress.upload();
      two.progress.write(save({ losses: 5, xp: 5200 }));
      await two.progress.upload();
      await one.progress.upload();
      expect(saved()).toEqual(save({ wins: 6, xp: 6000 }));
      one.progress.write(save({ wins: 7, xp: 7000 }));
      two.progress.write(save({ losses: 6, xp: 5300 }));
      await one.progress.upload();
      expect(saved()).toEqual(save({ wins: 7, xp: 7000 }));
      expect(await next()).toEqual(save({ wins: 7, xp: 7000 }));
      expect([one, two].map(({ progress, say }) => [progress.elsewhere(), progress.stopped(), say.mock.calls.length])).toEqual([[false, false, 0], [true, false, 1]]);
    });

    it('never uploads a save from the other tab', async () => {
      const { one, two, saved } = await twoTabs();
      two.progress.write(save({ losses: 5, xp: 5200 }));
      one.progress.write(save({ wins: 6, xp: 6000 }));
      await one.progress.upload();
      expect(saved()).toEqual(save());
      await two.progress.upload();
      expect(saved()).toEqual(save({ losses: 5, xp: 5200 }));
    });
  });

  it('stops saving in the browser once another device has saved to the account', async () => {
    const account = fakeAccount();
    const [here, there] = [await session({ account }), await session({ from: null, account })];
    there.progress.write(save({ wins: 6 }));
    await there.progress.upload();
    here.progress.write(save({ xp: 5100 }));
    await here.progress.upload();
    here.progress.write(save({ xp: 5200 }));
    expect(savedBytes({ 'save/progress.bin': here.storage.getItem('cozy-bo1-progress:abc') })).toEqual(save({ xp: 5100 }));
    expect((await here.open()).read()).toEqual(save({ wins: 6 }));
  });

  it('keeps saving after the browser storage is cleared', async () => {
    const { progress, storage, account } = await session();
    storage.setItem('cozy-bo1-progress:abc', '');
    progress.write(save({ xp: 5100 }));
    await progress.upload();
    expect(savedBytes(account.files)).toEqual(save({ xp: 5100 }));
  });

  it('plays on and saves to the account when the browser storage is full', async () => {
    const storage = memoryStorage();
    const { setItem } = storage;
    const { progress, open, say, account } = await session({ storage });
    storage.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    progress.write(save({ xp: 5100 }));
    await progress.upload();
    progress.write(save({ xp: 5200 }));
    await progress.upload();
    expect(savedBytes(account.files)).toEqual(save({ xp: 5200 }));
    expect([progress.elsewhere(), progress.stopped()]).toEqual([false, false]);
    expect(say.mock.calls).toEqual([['This session cannot be kept in this browser, because its storage is full.']]);
    expect((await open()).read()).toEqual(save({ xp: 5200 }));

    storage.setItem = setItem;
    progress.write(save({ xp: 5300 }));
    await progress.upload();
    expect((await open()).read()).toEqual(save({ xp: 5300 }));
  });

  describe('when a page closes or an answer gets lost', () => {
    function slowAccount() {
      const account = fakeAccount();
      const answers = [];
      const { request } = account;
      let mode = 'now';
      account.request = vi.fn(async (options) => {
        if (options.method !== 'PUT' || mode === 'now') return request(options);
        if (mode === 'offline') throw new Error('offline');
        const reply = await request(options);
        if (mode === 'lost') throw new Error('no answer');
        if (mode === 'cut off by the proxy') return { ok: false, status: 502 };
        return new Promise((done) => { answers.push(() => done(reply)); });
      });
      return Object.assign(account, { set: (next) => { mode = next; }, answer: () => { mode = 'now'; answers.shift()(); } });
    }
    const puts = (account) => account.request.mock.calls.filter(([{ method }]) => method === 'PUT').length;

    it('saves what the game did last, waits for the upload under way and sends the rest', async () => {
      const account = slowAccount();
      const { progress } = await session({ account });
      account.set('slow');
      progress.write(save({ xp: 5100 }));
      const first = progress.upload();
      progress.follow(() => progress.write(save({ wins: 6, xp: 6000 })));
      const leaving = progress.upload();
      await vi.waitFor(() => expect(puts(account)).toBe(1));
      account.answer();
      await Promise.all([first, leaving]);
      expect(puts(account)).toBe(2);
      expect(savedBytes(account.account.files)).toEqual(save({ wins: 6, xp: 6000 }));
    });

    it('keeps newer progress in the browser when the page closes during an upload', async () => {
      const account = slowAccount();
      const { progress, open } = await session({ account });
      account.set('slow');
      progress.write(save({ xp: 5100 }));
      progress.upload();
      await vi.waitFor(() => expect(puts(account)).toBe(1));
      progress.follow(() => progress.write(save({ wins: 6, xp: 6000 })));
      await progress.upload(true);
      expect(puts(account)).toBe(1);
      const next = await open();
      expect(next.read()).toEqual(save({ wins: 6, xp: 6000 }));
      account.set('now');
      await next.upload();
      expect(savedBytes(account.account.files)).toEqual(save({ wins: 6, xp: 6000 }));
    });

    it.each(['lost', 'offline', 'cut off by the proxy'])('goes on saving after an upload that was %s', async (how) => {
      const account = slowAccount();
      const { progress, say } = await session({ account });
      account.set(how);
      progress.write(save({ xp: 5100 }));
      await progress.upload();
      account.set('now');
      progress.write(save({ xp: 5200 }));
      await progress.upload(true);
      expect(progress.elsewhere()).toBe(false);
      await progress.upload();
      expect(savedBytes(account.account.files)).toEqual(save({ xp: 5200 }));
      expect(say).not.toHaveBeenCalled();
    });

    it('takes the account save when another device played after the last upload', async () => {
      const account = fakeAccount();
      const { progress, open, storage } = await session({ account });
      progress.write(save({ xp: 5100 }));
      await progress.upload();
      progress.write(save({ xp: 5200 }));
      const other = await session({ from: null, account });
      other.progress.write(save({ wins: 6, xp: 7000 }));
      await other.progress.upload();
      expect((await open()).read()).toEqual(save({ wins: 6, xp: 7000 }));
      expect(savedBytes({ 'save/progress.bin': storage.getItem('cozy-bo1-progress:abc') })).toEqual(save({ wins: 6, xp: 7000 }));
    });
  });

  it('keeps matches and a Prestige that did not reach the account before the page closed', async () => {
    const { progress, open, report } = await session({ from: save({ xp: RANK_50 - 100 }) });
    for (const step of [{ xp: RANK_50 }, { xp: 0, prestige: 1 }, { xp: 900, wins: 6, prestige: 1 }]) progress.write(save(step));
    const next = await open();
    expect(next.read()).toEqual(save({ xp: 900, wins: 6, prestige: 1 }));
    expect(report).not.toHaveBeenCalled();
  });

  it.each([['a lower Prestige', { prestige: 1, xp: 9000 }], ['less XP', { prestige: 2, xp: 100 }], ['an impossible Prestige', { prestige: 90, xp: 9000 }]])(
    'goes back to the account save when the browser holds %s', async (_, bad) => {
      const { open, storage } = await session({ from: save({ prestige: 2 }) });
      storage.setItem('cozy-bo1-progress:abc', textOf(save(bad)));
      expect((await open()).read()).toEqual(save({ prestige: 2 }));
    });

  it('starts over from a save that holds nothing', async () => {
    const account = fakeAccount();
    Object.assign(account.account, { rev: 4, files: { 'save/progress.bin': textOf(new Uint8Array(39272)) } });
    const storage = memoryStorage();
    storage.setItem('cozy-bo1-progress:abc', textOf(new Uint8Array(39272)));
    const { progress } = await session({ from: null, account, storage });
    expect([progress.stopped(), progress.read().length]).toEqual([false, 0]);
    progress.write(save({ xp: 300 }));
    await progress.upload();
    expect(savedBytes(account.account.files)).toEqual(save({ xp: 300 }));
  });

  it('plays from the account copy in this browser while the account cannot be reached', async () => {
    const token = `wp.x.${btoa(JSON.stringify({ sub: 'user-1' }))}`;
    const [account, storage] = [fakeAccount(), memoryStorage()];
    const open = (request) => openProgress({ storage, token, request });
    const first = await open(account.request);
    first.write(save());
    await first.upload();
    const offline = await open(async () => { throw new Error('offline'); });
    expect(offline.read()).toEqual(save());
    offline.write(save({ wins: 6 }));
    await offline.upload();
    const back = await open(account.request);
    expect(back.read()).toEqual(save({ wins: 6 }));
    await back.upload();
    expect(savedBytes(account.account.files)).toEqual(save({ wins: 6 }));
  });

  it('names the save it compared with when it refuses one', async () => {
    const { progress, report } = await session();
    progress.write(save({ xp: 6000 }));
    progress.write(save({ xp: 5500 }));
    expect(report.mock.calls[0][0]).toMatch(/^save refused \(xp\): .* xp 6000 .*, then .* xp 5500 /);
  });

  it('still plays when the account cannot be reached', async () => {
    const say = vi.fn();
    const progress = await openProgress({ storage: memoryStorage(), token: 'wp.x', say, request: async () => { throw new Error('offline'); } });
    progress.write(save());
    await progress.upload();
    expect(progress.read()).toEqual(save());
    expect(say).toHaveBeenCalledOnce();
  });

  it('saves what the game does in a win, a loss, a draw, a match left halfway and a Prestige', async () => {
    const { progress, account, say, report } = await session();
    const steps = [
      { losses: 5 }, { losses: 4, wins: 6, completed: 11, xp: 6000 },
      { losses: 5, wins: 6, completed: 11, xp: 6000 }, { losses: 5, wins: 6, completed: 12, xp: 6200 },
      { losses: 6, wins: 6, completed: 12, xp: 6200 }, { losses: 5, wins: 6, ties: 2, completed: 13, xp: 6500 },
      { losses: 6, wins: 6, ties: 2, completed: 13, xp: 6700 },
      { losses: 7, wins: 6, ties: 2, completed: 13, xp: 6700 }, { losses: 6, wins: 7, ties: 2, completed: 14, xp: RANK_50 },
      { losses: 6, wins: 7, ties: 2, completed: 14, xp: 0, prestige: 1 }, { losses: 6, wins: 8, ties: 2, completed: 15, xp: 900, prestige: 1 },
    ];
    for (const step of steps) {
      progress.write(save(step));
      expect(progress.read()).toEqual(save(step));
      await progress.upload();
      expect(savedBytes(account.files)).toEqual(save(step));
    }
    expect([progress.stopped(), say.mock.calls, report.mock.calls]).toEqual([false, [], []]);
  });

  it.each([
    ['a record that started over', { wins: 0, losses: 1, ties: 1, completed: 1 }],
    ['fewer wins', { wins: 4 }], ['fewer draws', { ties: 0 }], ['fewer finished matches', { completed: 9 }], ['less XP', { xp: 4999 }],
    ['two losses gone', { losses: 2 }], ['a lower Prestige', { prestige: 1 }, { prestige: 2, xp: 0 }],
    ['two Prestiges at once', { xp: 0, prestige: 2 }, { xp: RANK_50 }], ['a Prestige before level 50', { xp: 0, prestige: 1 }],
    ['a Prestige past the last one', { xp: 0, prestige: 16 }, { xp: RANK_50, prestige: 15 }],
    ['a Prestige that keeps its XP', { xp: RANK_50, prestige: 1 }, { xp: RANK_50 }],
    ['a Prestige that loses wins', { xp: 0, prestige: 1, wins: 0 }, { xp: RANK_50 }],
  ])('keeps the last good save after %s, says so once and stops saving', async (_, bad, before = {}) => {
    const { progress, account, say, report } = await session({ from: save(before) });
    progress.write(save(bad));
    progress.write(save({ ...before, wins: 9 }));
    await progress.upload();
    expect(progress.read()).toEqual(save(before));
    expect([account.rev, progress.stopped()]).toEqual([1, true]);
    expect(say.mock.calls).toEqual([[expect.stringMatching(/^This session is not being saved\./)]]);
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0][0]).toMatch(/^save refused \(\w+\): won \d+ lost \d+ .*, then won \d+ /);
    expect(report.mock.calls[0][0].length).toBeLessThan(160);
  });

  describe('entering the next Prestige', () => {
    const top = save({ xp: RANK_50 });
    const next = save({ xp: 0, prestige: 1 });
    const reset = 'exec mp/prestige_reset.cfg';
    async function enter({ from = top, asked = 'from=0&rev=1', outcome = [next], state = 0, during = () => {} } = {}) {
      const run = await session({ from });
      const game = fakeGame({ size: 39272, states: [state] });
      const steps = [...outcome];
      const sleep = async () => {
        if (!game.ran.includes(reset) || !steps.length) return;
        steps.shift().forEach((byte, i) => { game.block[i] = byte; });
        game.version += 1;
        during(run);
      };
      const ended = await runMatch(game, params(`mode=mp&match=prestige&${asked}`), { progress: run.progress, sleep });
      return { ...run, game, ended, saved: savedBytes(run.account.files) };
    }

    it('lets the game reset the rank and saves it once the reset is complete', async () => {
      const { ended, saved, game } = await enter({ outcome: [save({ xp: RANK_50, prestige: 1 }), next] });
      expect([ended, saved]).toEqual([{}, next]);
      expect(game.ran.filter((line) => line === reset)).toHaveLength(1);
      expect(game.ran.some((line) => line.startsWith('map ') || line.startsWith('openmenu'))).toBe(false);
    });

    it.each([
      ['before the last XP', { from: save({ xp: RANK_50 - 1 }) }],
      ['past the last Prestige', { from: save({ xp: RANK_50, prestige: 15 }), asked: 'from=15&rev=1' }],
      ['when another match was saved after the copy', { asked: 'from=0&rev=0' }],
      ['without the save the copy was made from', { asked: 'from=0' }],
      ['from another Prestige than the one asked about', { from: save({ xp: RANK_50, prestige: 2 }), asked: 'from=1&rev=1' }],
      ['from a link with an empty or negative number', { from: next, asked: 'from=-1&rev=1' }],
      ['while a match starts', { state: 3 }],
    ])('never resets %s', async (_, given) => {
      const { ended, saved, game, account } = await enter(given);
      expect(ended.problem).toMatch(/Your rank (is as it was|changed in another tab)/);
      expect(game.ran).not.toContain(reset);
      expect([saved, account.rev]).toEqual([given.from || top, 1]);
    });

    it.each([['did nothing', []], ['lost the record too', [save({ xp: 0, prestige: 1, wins: 0 })]], ['stopped halfway', [save({ xp: RANK_50, prestige: 1 })]]])('keeps the old rank when the reset %s', async (_, outcome) => {
      const { ended, saved, progress } = await enter({ outcome });
      expect(ended.problem).toContain('Your rank is as it was.');
      expect([saved, progress.read()]).toEqual([top, top]);
    });

    it('says that the rank moved when another device saved during the reset', async () => {
      const elsewhere = save({ xp: RANK_50, losses: 5 });
      const { ended, saved } = await enter({ during: ({ account }) => Object.assign(account, { rev: 2, files: { 'save/progress.bin': textOf(elsewhere) } }) });
      expect(ended.problem).toMatch(/^Your rank changed in another tab or on another device/);
      expect(saved).toEqual(elsewhere);
    });

    it('blames the connection when the account cannot be read', async () => {
      const account = fakeAccount();
      account.request.mockImplementation(async () => { throw new Error('offline'); });
      const { progress } = await session({ account });
      const game = fakeGame({ size: 39272 });
      const ended = await runMatch(game, params('mode=mp&match=prestige&from=0&rev=1'), { progress, sleep: async () => {} });
      expect(ended.problem).toBe('Your account could not be reached. Your rank is as it was.');
      expect(game.ran).toEqual([]);
    });

    it('sends a reset that was done but not sent, without a second one', async () => {
      const first = await enter({ during: ({ request }) => request.mockImplementation(async () => { throw new Error('offline'); }) });
      expect(first.ended.problem).toMatch(/^You are Prestige 1 in this browser/);
      expect(savedBytes(first.account.files)).toEqual(top);
      first.request.mockImplementation(first.online);
      const game = fakeGame({ size: 39272 });
      const ended = await runMatch(game, params('mode=mp&match=prestige&from=0&rev=1'), { progress: await first.open(), sleep: async () => {} });
      expect([ended, game.ran]).toEqual([{}, []]);
      expect(savedBytes(first.account.files)).toEqual(next);
    });
  });

  it('does not let losses drain away one match at a time', async () => {
    const { progress, storage } = await session();
    progress.write(save({ losses: 3 }));
    await progress.upload();
    progress.write(save({ losses: 2 }));
    expect(progress.stopped()).toBe(true);
    expect(savedBytes({ 'save/progress.bin': storage.getItem('cozy-bo1-progress:abc') })).toEqual(save({ losses: 3 }));
  });

  it('keeps a save it cannot read, wherever it is, and one the game could not write', async () => {
    const broken = await session();
    broken.progress.write(new Uint8Array(39272));
    expect([broken.progress.stopped(), broken.progress.read()]).toEqual([true, save()]);

    const account = fakeAccount();
    Object.assign(account.account, { rev: 4, files: { 'save/progress.bin': 'AAAA' } });
    const unread = await session({ from: null, account });
    unread.progress.write(save());
    await unread.progress.upload();
    expect([unread.progress.stopped(), account.account.rev, account.account.files]).toEqual([true, 4, { 'save/progress.bin': 'AAAA' }]);

    const storage = memoryStorage();
    storage.setItem('cozy-bo1-progress:abc', 'AAAA');
    const local = await session({ from: null, storage });
    local.progress.write(save());
    expect([local.progress.stopped(), storage.getItem('cozy-bo1-progress:abc')]).toEqual([true, 'AAAA']);

    const fresh = await session({ from: null });
    fresh.progress.write(new Uint8Array(39272));
    fresh.progress.write(save({ wins: 0, losses: 1, ties: 0, completed: 0, xp: 0 }));
    expect(fresh.progress.stopped()).toBe(false);
    expect(fresh.progress.read()).toHaveLength(39272);
  });

  it('goes back to the account save when the browser holds a damaged one', async () => {
    const { open, storage, report } = await session();
    const damaged = textOf(save({ wins: 0, losses: 1, completed: 1 }));
    storage.setItem('cozy-bo1-progress:abc', damaged);
    const next = await open();
    expect([next.read(), next.stopped()]).toEqual([save(), false]);
    expect(storage.getItem('cozy-bo1-progress:abc:refused')).toBe(damaged);
    expect(report).toHaveBeenCalledOnce();
    next.write(save({ wins: 6 }));
    expect(next.read()).toEqual(save({ wins: 6 }));
  });

  it('plays on after it stopped saving, and says so with each result', async () => {
    const game = fakeGame({ states: [0, 10, 10, 0, 0] });
    const [show, end, say] = [vi.fn(), vi.fn(), vi.fn()];
    const progress = { read: () => new Uint8Array(0), write() {}, upload() {}, stopped: () => true };
    const after = { open() {}, close() {}, skipped: () => false, show };
    await runMatch(game, params('mode=mp&match=host&bots=3'), {
      progress, after, results: { start: () => ({ end }) }, say, sleep: async () => {}, running: forChecks(8),
    });
    expect(say).toHaveBeenCalledWith(expect.stringMatching(/not being saved/));
    expect(show).toHaveBeenCalledWith(null, null, expect.objectContaining({ seen: null, dropped: false, saved: expect.stringMatching(/not being saved/) }));
    expect(end).not.toHaveBeenCalled();
  });

  it('says with each result that rank is saved from another tab', async () => {
    const [show, end, uploads] = [vi.fn(), vi.fn(async () => ({})), vi.fn()];
    const progress = { read: () => new Uint8Array(0), write() {}, upload: uploads, stopped: () => false, elsewhere: () => true };
    await runMatch(fakeGame({ states: [0, 10, 10, 0, 0] }), params('mode=mp&match=host&bots=3'), {
      progress, after: { open() {}, close() {}, skipped: () => false, show }, results: { start: () => ({ end }) }, sleep: async () => {}, running: forChecks(8),
    });
    expect(show.mock.calls.at(-1)[2].saved).toMatch(/another tab or on another device/);
    expect(uploads).toHaveBeenCalledOnce();
  });

  describe('local split-screen (2P-4P)', () => {
    it('parses local_players and splitscreen=1 without changing 1P match objects', () => {
      expect(params('mode=zm&match=host&map=zombie_theater&players=1')).toEqual({ solo: true, map: 'zombie_theater' });
      expect(params('mode=zm&match=host&map=zombie_theater&players=1&local_players=1')).toEqual({ solo: true, map: 'zombie_theater' });
      expect(params('mode=zm&match=host&map=zombie_theater&players=2&local_players=2')).toEqual({
        solo: true, map: 'zombie_theater', localPlayers: 2,
      });
      expect(params('mode=zm&match=host&map=zombie_theater&players=1&splitscreen=1')).toEqual({
        solo: true, map: 'zombie_theater', localPlayers: 2,
      });
      expect(params('mode=zm&match=host&map=zombie_theater&players=4&local_players=2&friends=1')).toEqual({
        zombies: true, kind: 'host', map: 'zombie_theater', players: 4, localPlayers: 2,
      });
      expect(params('mode=mp&match=host&map=mp_nuked&gametype=tdm&bots=6&players=1&local_players=4')).toEqual({
        kind: 'host', map: 'mp_nuked', gametype: 'tdm', difficulty: 'normal', bots: 6, players: 4, localPlayers: 4,
      });
    });

    it('launches MP split-screen host and join without disableallclients or party_maxlocalplayers 1', async () => {
      const mp1 = hostCommands(params('mode=mp&match=host&map=mp_nuked&gametype=tdm&bots=6&players=1'));
      expect(mp1).toContain('disableallclients');
      expect(mp1).toContain('party_maxlocalplayers 1');

      const mp3 = hostCommands(params('mode=mp&match=host&map=mp_nuked&gametype=tdm&bots=6&players=3&local_players=3'));
      expect(mp3).not.toContain('disableallclients');
      expect(mp3).not.toContain('splitscreen 0');
      expect(mp3).not.toContain('party_maxlocalplayers 1');
      expect(mp3).toContain('splitscreen 1');
      expect(mp3).toContain('party_maxlocalplayers 3');
      expect(mp3).toContain('splitscreen_playerCount 3');
      expect(mp3.at(-1)).toBe('map mp_nuked');

      const joinGame = fakeGame({ states: [0] });
      await runMatch(joinGame, params('mode=mp&match=join&map=mp_nuked&gametype=tdm&players=2&local_players=2'), {
        progress: await openProgress({ storage: memoryStorage() }),
        sleep: async () => {},
        running: forChecks(1),
      });
      expect(joinGame.ran).not.toContain('disableallclients');
      expect(joinGame.ran).not.toContain('party_maxlocalplayers 1');
      expect(joinGame.ran).toContain('splitscreen 1');
      expect(joinGame.ran).toContain('party_maxlocalplayers 2');
    });

    it('launches Zombies solo couch and online room split-screen with splitscreen 1 and N local clients', async () => {
      const zm1 = zombiesHostCommands(params('mode=zm&match=host&map=zombie_theater&players=2'));
      expect(zm1).toContain('disableallclients');
      expect(zm1).toContain('splitscreen 0');

      const zmRoom = zombiesHostCommands(params('mode=zm&match=host&map=zombie_theater&players=4&local_players=2&friends=1'));
      expect(zmRoom).not.toContain('disableallclients');
      expect(zmRoom).not.toContain('splitscreen 0');
      expect(zmRoom).not.toContain('party_maxlocalplayers 1');
      expect(zmRoom).toContain('splitscreen 1');
      expect(zmRoom).toContain('party_maxlocalplayers 2');
      expect(zmRoom).toContain('splitscreen_playerCount 2');

      const soloSplit = fakeGame();
      await runMatch(soloSplit, params('mode=zm&match=host&map=zombie_theater&players=2&local_players=2'), {
        sleep: async () => {},
        running: forChecks(2),
      });
      expect(soloSplit.ran).not.toContain('disableallclients');
      expect(soloSplit.ran).not.toContain('splitscreen 0');
      expect(soloSplit.ran).toContain('splitscreen 1');
      expect(soloSplit.ran).toContain('party_maxlocalplayers 2');
      expect(soloSplit.ran).toContain('splitscreen_playerCount 2');
      expect(soloSplit.ran.at(-1)).toBe('map zombie_theater');
    });
  });

  describe('in-place MP map switching and Ranked slot sync', () => {
    it('switches map, gametype, and bots in-place during the post-match break and prefetches the next map', async () => {
      const game = fakeGame({ size: 1, states: [10, 0, 0, 0, 10] });
      const after = Object.assign(fakePanel(), { nextMatches: [], nextMatch(next) { this.nextMatches.push(next); } });
      const prefetched = [];
      const marks = [];
      let check = 0;
      const running = () => {
        check += 1;
        if (check === 4) after.skip = true;
        return check <= 5;
      };
      const roomState = vi.fn(async () => ({
        mode: 'mp',
        total_human_players: 2,
        settings: { mode: 'mp', map: 'mp_firingrange', gametype: 'dom', bots: 0, bot_difficulty: 'hard' },
      }));
      await runMatch(game, params('mode=mp&match=host&map=mp_nuked&gametype=tdm&bots=6'), {
        progress: await openProgress({ storage: memoryStorage() }),
        after,
        sleep: async () => {},
        running,
        bootMark: (stage, detail) => marks.push([stage, detail]),
        roomState,
        prefetchMap: (map) => prefetched.push(map),
      });
      expect(marks).toEqual([['in-game', 'mp_nuked'], ['in-game', 'mp_firingrange']]);
      expect(prefetched).toEqual(['mp_firingrange']);
      expect(after.nextMatches).toEqual([expect.objectContaining({ map: 'mp_firingrange', gametype: 'dom', bots: 0 })]);
      expect(game.ran.filter((line) => line.startsWith('map '))).toEqual(['map mp_nuked', 'map mp_firingrange']);
      expect(game.ran).toContain('g_gametype dom');
      expect(game.ran).toContain('set bot_friends 0');
      expect(game.ran).toContain('set bot_enemies 0');
      expect(game.ran).toContain('set bot_difficulty hard');
    });

    it('falls back cleanly to full reload via onModeChange when the host switches MP to Zombies', async () => {
      const game = fakeGame({ size: 1, states: [10, 0, 0, 0] });
      const uploads = vi.fn(async () => {});
      const progress = { read: () => new Uint8Array(0), write() {}, upload: uploads, stopped: () => false };
      const modeChanged = vi.fn();
      const after = fakePanel();
      await runMatch(game, params('mode=mp&match=host&map=mp_nuked&gametype=tdm&bots=6'), {
        progress,
        after,
        sleep: async () => {},
        running: forChecks(10),
        roomState: async () => ({ mode: 'zm', settings: { mode: 'zm', map: 'zombie_theater' } }),
        onModeChange: modeChanged,
      });
      expect(modeChanged).toHaveBeenCalledTimes(1);
      expect(uploads).toHaveBeenCalled();
      expect(game.ran.filter((line) => line.startsWith('map '))).toEqual(['map mp_nuked']);
    });

    it('isolates Ranked profile storage and endpoint from Combat Training', async () => {
      const storage = memoryStorage();
      const seenUrls = [];
      const rankedBytes = save({ xp: 8000, prestige: 1 });
      const ctBytes = save({ xp: 1000, prestige: 0 });
      const ct = await openProgress({
        storage,
        token: 'wp.ct',
        request: async () => Response.json({ user_key: 'u1', rev: 1, files: { 'save/progress.bin': textOf(ctBytes) } }),
      });
      const ranked = await openProgress({
        storage,
        token: 'wp.ranked',
        ranked: true,
        request: async (options) => {
          seenUrls.push(options.method || 'GET');
          return Response.json({ user_key: 'u1', rev: 2, files: { 'save/progress.bin': textOf(rankedBytes) } });
        },
      });
      expect(ct.read()).toEqual(ctBytes);
      expect(ranked.read()).toEqual(rankedBytes);
      expect(storage.getItem('cozy-bo1-progress:u1')).toBe(textOf(ctBytes));
      expect(storage.getItem('cozy-bo1-ranked-progress:u1')).toBe(textOf(rankedBytes));
      expect(seenUrls).toEqual(['GET']);
    });
  });
});
