import { describe, expect, it, vi } from 'vitest';
import { createCarryOn, readLine, sendLine } from '../../../backend/arcade/bo1_web/carry-on.mjs';
import { followZombies } from '../../../backend/arcade/bo1_web/zombies.mjs';

const line = (round = 14, { map = 'zombie_theater', score = 18450 } = {}) => `v1|${map}|${round}|${score}|mp40_zm:0:0,m1911_upgraded_zm:6:48:4|1|frag_grenade_zm:0|bowie_knife_zm|specialty_armorvest,specialty_quickrevive|2|1|0,2|-|stage_chest|17:3`;
const store = () => {
  const kept = new Map();
  return { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
};

describe('A solo Zombies game to carry on', () => {
  it('reads only what the game writes', () => {
    expect(readLine(line())).toEqual({ line: line(), map: 'zombie_theater', round: 14, score: 18450 });
    for (const bad of [null, '', 'v2' + line().slice(2), line().replace('|1|', '|1;quit|'), `${line()}|x`, line(0), line().replace('17:3', 'a b'), line().replace('17:3', 'x'.repeat(900))]) {
      expect(readLine(bad)).toBeNull();
    }
  });

  it('offers a game from round 2 on, for a week, to the player it belongs to', () => {
    const storage = store();
    let at = 1_000_000;
    const mine = createCarryOn({ storage, account: 'a', now: () => at });
    mine.keep('zombie_theater', { line: line(), id: 'm1', played: 5 });
    mine.keep('zombie_pentagon', { line: line(1, { map: 'zombie_pentagon' }), id: 'm2' });
    expect(mine.find('zombie_theater')).toMatchObject({ id: 'm1', round: 14, score: 18450, played: 5 });
    expect([mine.find('zombie_pentagon'), mine.find('zombie_moon')]).toEqual([null, null]);
    expect(createCarryOn({ storage, account: 'b', now: () => at }).find('zombie_theater')).toBeNull();
    at += 8 * 86_400_000;
    expect(mine.find('zombie_theater')).toBeNull();
    at = 1_000_001;
    mine.drop('zombie_theater');
    expect(mine.find('zombie_theater')).toBeNull();
    expect(createCarryOn({ storage: null }).find('zombie_theater')).toBeNull();
  });

  it('gives the whole line to the game at once', () => {
    const game = { _rex_bo1_cmd: vi.fn() };
    expect(sendLine(game, line(), (text) => text)).toBe(true);
    expect(game._rex_bo1_cmd).toHaveBeenCalledWith(`set bo1zm_resume ${line()}`);
    expect(sendLine({}, line(), (text) => text)).toBe(false);
  });
});

function play({ carried = null, storage = store() } = {}) {
  const carry = createCarryOn({ storage });
  const starts = [];
  const sent = [];
  let reading = null;
  let written = null;
  const matches = {
    signedIn: true, flush: async () => {}, history: async () => ({ best_by_map: [] }),
    start: (about) => {
      starts.push(about);
      const send = async (facts) => { sent.push(facts); return { match: {} }; };
      return { id: about.id || `new-${starts.length}`, update: send, end: send };
    },
  };
  const panel = { show: () => {}, open: () => {}, close: () => {} };
  const score = followZombies({ read: () => reading, matches, panel, carry: { ...carry, read: () => readLine(written) }, carried });
  const see = (now, text = written) => {
    written = text;
    const { points = 0, kills = 0, headshots = 0, downs = 0, revives = 0, ...rest } = now;
    reading = { map: 'zombie_theater', restart: 0, over: false, totals: false, watching: false, seats: [{ id: 0, me: true, name: 'Me', points, kills, headshots, downs, revives }], ...rest };
    score.check();
    score.check();
  };
  return { carry, starts, sent, see, storage };
}

describe('Results of a solo game that carries on', () => {
  it('keeps each round from the second on, and forgets the game when it is over', () => {
    const { carry, see } = play();
    see({ time: 1, round: 1, points: 500 }, line(1, { score: 500 }));
    expect(carry.find('zombie_theater')).toBeNull();
    see({ time: 2, round: 2, points: 900, kills: 7 });
    expect(carry.find('zombie_theater')).toBeNull();
    see({ time: 3, round: 2, points: 900, kills: 7, headshots: 3 }, line(2, { score: 900 }));
    expect(carry.find('zombie_theater')).toMatchObject({ round: 2, score: 900, id: 'new-1', stats: { points: 900, kills: 7, headshots: 3, downs: 0, revives: 0 } });
    see({ time: 4, round: 2, points: 400, kills: 9, over: true, totals: true });
    expect(carry.find('zombie_theater')).toBeNull();
  });

  it('goes on in the same match, with the numbers from before', () => {
    const storage = store();
    createCarryOn({ storage }).keep('zombie_theater', { line: line(), id: 'm1', played: 3_600_000, stats: { points: 60000, kills: 300, headshots: 90, downs: 1, revives: 0 } });
    const { carry, starts, sent, see } = play({ storage, carried: createCarryOn({ storage }).find('zombie_theater') });
    see({ time: 1, round: 5, points: 500 }, '');
    expect(starts).toEqual([]);
    see({ time: 2, round: 5, points: 500 }, line());
    expect(starts).toHaveLength(1);
    expect(starts[0].id).toBe('m1');
    expect(Math.round((Date.now() - Date.parse(starts[0].started_at)) / 1000)).toBe(3600);
    see({ time: 3, round: 14, points: 18450 });
    see({ time: 4, round: 14, points: 18550, kills: 1 });
    see({ time: 5, round: 15, points: 19000, kills: 5, headshots: 2 }, line(15, { score: 19000 }));
    expect(sent.at(-1)).toEqual({ kills: 305, extras: { points: 60550, players: 1, headshots: 92, downs: 1, revives: 0, round: 15 } });
    expect(carry.find('zombie_theater')).toMatchObject({ round: 15, id: 'm1', stats: { points: 60550, kills: 305 } });
    see({ time: 6, round: 15, points: 19600, kills: 9, headshots: 2, over: true, totals: true });
    expect(sent.at(-1)).toMatchObject({ kills: 309, extras: { points: 61150, round: 15 } });
  });

  it('counts a game that began at round 1 after all as a new one, and still offers the old one', () => {
    const storage = store();
    createCarryOn({ storage }).keep('zombie_theater', { line: line(), id: 'm1', played: 5, stats: {} });
    const { carry, starts, sent, see } = play({ storage, carried: createCarryOn({ storage }).find('zombie_theater') });
    see({ time: 1, round: 1, points: 500 }, line(1, { score: 500 }));
    expect(starts[0].id).toBeUndefined();
    expect(carry.find('zombie_theater')).toMatchObject({ round: 14 });
    see({ time: 2, round: 2, points: 800, kills: 6 }, line(2, { score: 800 }));
    expect(sent.at(-1)).toMatchObject({ kills: 6, extras: { points: 800, round: 2 } });
    expect(carry.find('zombie_theater')).toMatchObject({ round: 2, id: 'new-1' });
  });
});
