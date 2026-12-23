import { describe, expect, it, vi } from 'vitest';
import {
  botTeams, hostCommands, matchFromParams, openProgress, readProgress, runMatch, supportsMatches, writeProgress,
} from '../../../backend/arcade/bo1_web/match.mjs';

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
  it('starts the chosen Zombies map at once when alone, and leaves the menus to friends', async () => {
    const solo = params('mode=zm&match=host&map=zombie_moon&players=1');
    expect(solo).toEqual({ solo: true, map: 'zombie_moon' });
    expect(params('mode=zm&match=host&map=mp_nuked;quit&players=1').map).toBe('zombie_theater');
    expect(params('mode=zm&match=host&map=zombie_moon&players=2')).toBeNull();
    expect(params('mode=zm&match=join&map=zombie_moon&players=1')).toBeNull();
    const game = fakeGame();
    await runMatch(game, solo, { sleep: async () => {} });
    expect(game.ran).toEqual(['map zombie_moon']);
    expect(game.version).toBe(0);
  });

  it('drops anything that is not a plain name and keeps to 18 players', () => {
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

  it('loads the map last, after ranked play is on', () => {
    const lines = hostCommands(params('mode=mp&match=host&map=mp_villa&gametype=dom&bots=3&bot_difficulty=hard'));
    expect(lines.at(-1)).toBe('map mp_villa');
    expect(lines).toContain('set xblive_basictraining 1');
    expect(lines).toContain('set bot_difficulty hard');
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

  it('knows an older copy of the game cannot do this', () => {
    const match = params('mode=mp&match=host');
    expect(supportsMatches({}, match)).toBe(false);
    expect(supportsMatches(fakeGame(), match)).toBe(true);
    expect(supportsMatches({ _rex_bo1_cmd_char() {} }, params('mode=zm&match=host&players=1'))).toBe(true);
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
