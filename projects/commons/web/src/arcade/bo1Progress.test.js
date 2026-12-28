// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { equip, matchReport, matchResult, optionsFor, rankOf, readProgress, slotsOf, streakOptions, toggleStreak, withProgress } from '../../../backend/arcade/bo1_web/progress.mjs';
import { savedGame, stat } from './bo1SavedGame.fixture.js';

const load = (values) => readProgress(savedGame(values));
const pick = (options, label) => options.find((option) => option.label === label);

describe('Black Ops saved progress', () => {
  it('reads rank, points and the default classes', () => {
    const bytes = load({ xp: 163500, points: 60000 });
    expect(rankOf(bytes)).toMatchObject({ level: 22, prestige: 0, points: 60000, left: 18500, next: { level: 23, labels: ['Uzi'] } });
    expect(Object.fromEntries(slotsOf(bytes, 0).map((slot) => [slot.id, slot.value]))).toMatchObject({
      primary: 'MP5K', primary_attachments: 'None', secondary: 'ASP', lethal: 'Frag', tactical: 'Willy Pete', equipment: 'None',
      perk1: 'Lightweight', perk2: 'Hardened', perk3: 'Tactical Mask',
    });
    expect(rankOf(load({ xp: 1262500 }))).toMatchObject({ level: 50, left: 0, fraction: 1, next: null });
    expect(rankOf(null)).toMatchObject({ level: 1, points: 0, left: 300 });
  });

  it('reports a won match, its best gun and the unlocks', () => {
    const before = load({ xp: 163400, points: 100, kills: 40, deaths: 30, wins: 2, losses: 5 });
    const after = load({ xp: 182100, points: 1990, kills: 57, deaths: 38, wins: 3, losses: 5, completed: 1, matchStreak: 6, mp5kKills: 11 });
    expect(matchReport(before, after)).toMatchObject({
      result: 'won', kills: 17, deaths: 8, xp: 18700, points: 1890, streak: 6, weapon: { label: 'MP5K', kills: 11 },
      before: { level: 22 }, after: { level: 23 }, unlocks: ['Uzi'],
    });
  });

  it('tells a loss, a draw and a match that did not count apart', () => {
    const before = load({ wins: 2, losses: 5, ties: 1 });
    expect(matchReport(before, load({ wins: 2, losses: 6, ties: 1 })).result).toBe('lost');
    expect(matchReport(before, load({ wins: 2, losses: 5, ties: 2 })).result).toBe('tied');
    // The save from before the match can already hold the loss the game takes back after a win.
    expect(matchReport(load({ losses: 6, completed: 8 }), load({ losses: 6, completed: 9 })).result).toBe('lost');
    expect(matchReport(load({ losses: 5, completed: 8 }), load({ losses: 6, completed: 9 }), 'dm')).toMatchObject({ result: null, finished: true });
    const leftover = load({ wins: 2, losses: 5, ties: 1, matchStreak: 9, mp5kKills: 4 });
    expect(matchReport(before, leftover)).toMatchObject({ result: null, streak: 0, weapon: null, unlocks: [] });
  });

  it('hands the arcade profile a result in its own words, and nothing for a match nobody played', () => {
    const before = load({ xp: 100, kills: 4, deaths: 3, wins: 2, losses: 5, ties: 1 });
    const drawn = load({ xp: 900, kills: 11, deaths: 5, wins: 2, losses: 5, ties: 2, matchStreak: 4 });
    expect(matchResult(before, drawn)).toEqual({ result: 'draw', kills: 7, deaths: 2, extras: { streak: 4, xp: 800 } });
    const left = load({ xp: 100, kills: 5, deaths: 3, wins: 2, losses: 5, ties: 1 });
    expect(matchResult(before, left)).toEqual({ kills: 1, deaths: 0, extras: { streak: 0, xp: 0 } });
    expect(matchResult(before, before)).toBeNull();
  });

  it('refuses a save of another size or version', () => {
    expect(readProgress({})).toBeNull();
    expect(readProgress({ 'save/progress.bin': btoa('short') })).toBeNull();
    const bytes = load({});
    bytes[7] = 105;
    expect(readProgress(withProgress({}, bytes))).toBeNull();
  });

  it('buys and equips a gun the way the game writes it', () => {
    const before = load({ xp: 163500, points: 60000 });
    const after = equip(before, 0, 'primary', 29);
    expect(stat(after, 'class1.primary')).toBe(29);
    expect(stat(after, 'item29.owned')).toBe(1);
    expect(stat(after, 'points')).toBe(58000);
    expect(stat(after, 'spent')).toBe(2000);
    expect(stat(before, 'class1.primary')).toBe(15);
    expect(stat(equip(after, 1, 'primary', 29), 'points')).toBe(58000);
  });

  it('locks guns by level, price and what else you own', () => {
    const guns = optionsFor(load({ xp: 163500, points: 1999 }), 0, 'primary');
    expect(pick(guns, 'AUG')).toMatchObject({ state: 'locked', note: 'Level 26' });
    expect(pick(guns, 'Famas')).toMatchObject({ state: 'locked', note: '2,000 points' });
    expect(pick(guns, 'Kiparis')).toMatchObject({ state: 'locked', note: 'Buy 7 more submachine guns first' });
    expect(pick(guns, 'M16')).toMatchObject({ state: 'owned' });
    expect(() => equip(load({ points: 60000 }), 0, 'primary', 27)).toThrow('AUG is locked: Level 26.');
  });

  it('swaps attachments, and fits a compatible pair only with Warlord', () => {
    let bytes = equip(load({ xp: 163500, points: 60000 }), 0, 'primary', 29);
    bytes = equip(bytes, 0, 'primary_attachments', 'elbit');
    expect(stat(bytes, 'class1.top')).toBe(4);
    expect(stat(bytes, 'weapon29.attachment4')).toBe(1);
    expect(stat(bytes, 'anyElbit')).toBe(1);
    expect(slotsOf(equip(bytes, 0, 'primary_attachments', 'silencer'), 0)[1].value).toBe('Suppressor');

    bytes = equip(bytes, 0, 'perk2', 168);
    expect(pick(optionsFor(bytes, 0, 'primary_attachments'), 'ACOG Sight')).toMatchObject({ state: 'locked', note: 'Not with Red Dot Sight' });
    bytes = equip(bytes, 0, 'primary_attachments', 'silencer');
    expect(slotsOf(bytes, 0)[1].value).toBe('Red Dot Sight + Suppressor');
    expect(slotsOf(equip(bytes, 0, 'perk2', 164), 0)[1].value).toBe('Red Dot Sight');
    expect(slotsOf(equip(bytes, 0, 'primary', 35), 0)[1].value).toBe('None');
  });

  it('dresses the character for perk 1, and sells Pro perks after their challenges', () => {
    const bytes = equip(load({ points: 60000 }), 0, 'perk1', 152);
    expect(stat(bytes, 'class1.body')).toBe(99);
    expect(pick(optionsFor(bytes, 0, 'perk1'), 'Scavenger Pro')).toMatchObject({ state: 'locked', note: '0 of 3 challenges' });
    const ready = equip(load({ points: 60000, proReady: 152 }), 0, 'perk1', 152);
    expect(pick(optionsFor(ready, 0, 'perk1'), 'Scavenger Pro')).toMatchObject({ state: 'buy', cost: 3000 });
    const pro = equip(ready, 0, 'perk1', 153);
    expect(stat(pro, 'class1.body')).toBe(99);
    expect(optionsFor(pro, 0, 'perk1').map((option) => option.label).slice(0, 4)).toEqual(['Lightweight', 'Lightweight Pro', 'Scavenger Pro', 'Ghost']);
    expect(pick(optionsFor(equip(ready, 1, 'perk1', 152), 1, 'perk1'), 'Scavenger')).toMatchObject({ selected: true });
  });

  it('sells looks at any level at the game’s own prices, once, and never below zero points', () => {
    const before = load({ points: 3000 });
    expect(rankOf(before).level).toBe(1);
    let bytes = equip(before, 0, 'primary_camo', 3);
    expect([stat(bytes, 'class1.camo'), stat(bytes, 'mp5k.camo3'), stat(bytes, 'points'), stat(bytes, 'spent')]).toEqual([3, 1, 2750, 250]);
    expect(equip(bytes, 0, 'primary_camo', 3)).toEqual(bytes);
    bytes = equip(equip(bytes, 0, 'primary_camo', 0), 0, 'primary_camo', 3);
    expect(stat(bytes, 'points')).toBe(2750);
    bytes = equip(equip(bytes, 0, 'face', 11), 0, 'primary_tag', 1);
    expect([stat(bytes, 'class1.face'), stat(bytes, 'face11.owned'), stat(bytes, 'class1.tag'), stat(bytes, 'mp5k.tag'), stat(bytes, 'points')]).toEqual([11, 1, 1, 1, 1250]);
    expect(() => equip(load({ points: 249 }), 0, 'primary_camo', 3)).toThrow('Red is locked: 250 points.');
    expect(pick(optionsFor(load({ points: 60000 }), 0, 'primary_camo'), 'Gold')).toMatchObject({ state: 'locked', note: 'Prestige 1' });
    expect(pick(optionsFor(load({ points: 60000, prestige: 1 }), 0, 'primary_camo'), 'Gold')).toMatchObject({ state: 'buy', cost: 50000 });
    expect(pick(optionsFor(before, 0, 'face'), 'Black Widow')).toMatchObject({ state: 'locked', note: 'Buy 4 more first' });
  });

  it('offers reticles and lenses only for a sight that shows them', () => {
    const names = (bytes) => slotsOf(bytes, 0).map((slot) => slot.id);
    let bytes = load({ points: 5000 });
    expect(names(bytes)).not.toContain('primary_reticle');
    bytes = equip(bytes, 0, 'primary_attachments', 'reflex');
    expect(names(bytes)).toEqual(expect.arrayContaining(['primary_reticle', 'primary_reticle_color', 'primary_lens']));
    bytes = equip(equip(bytes, 0, 'primary_reticle', 26), 0, 'primary_lens', 3);
    expect([stat(bytes, 'class1.reticle'), stat(bytes, 'mp5k.reticle26'), stat(bytes, 'class1.lens'), stat(bytes, 'mp5k.lens3'), stat(bytes, 'points')]).toEqual([26, 1, 3, 1, 3000]);
  });

  it('keeps killstreaks in order with one per kill count', () => {
    let bytes = load({ xp: 163500, points: 60000 });
    expect(pick(streakOptions(bytes), 'Gunship')).toMatchObject({ state: 'locked', note: 'Take one off first' });
    bytes = toggleStreak(bytes, 193);
    expect([1, 2, 3].map((n) => stat(bytes, `streak${n}`))).toEqual([194, 203, 192]);
    expect(pick(streakOptions(bytes), 'Napalm Strike')).toMatchObject({ state: 'locked', note: 'Same kills as Care Package' });
    bytes = toggleStreak(bytes, 195);
    expect([1, 2, 3].map((n) => stat(bytes, `streak${n}`))).toEqual([195, 194, 203]);
    expect(stat(bytes, 'points')).toBe(58800);
    expect(pick(streakOptions(load({ points: 60000 })), 'RC-XD')).toMatchObject({ state: 'locked', note: 'Level 10' });
  });
});
