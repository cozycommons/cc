// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { MISSIONS, STORIES, missionNumber, nextMission, storyOf, storyProgress } from './openbfStory.js';

const [rise, clones, empire] = STORIES;
const ids = rise.missions.map((m) => m.id);
const next = (done, played = done, story = rise) => nextMission({ done: new Set(done), played: new Set(played) }, story)?.id;

describe('Battlefront story', () => {
  it('lists the 18 missions in the engine’s order, each on its own map', () => {
    expect(ids).toEqual([
      'geo1', 'myg1', 'spa2', 'fel1', 'spa3', 'kas2', 'uta1', 'cor1', 'nab2', 'spa4', 'mus1', 'kam1', 'dea1', 'pol1', 'tan1', 'spa1', 'yav1', 'hot1',
    ].map((map) => `bf2_${map}`));
    expect(new Set(rise.missions.map((m) => m.label)).size).toBe(18);
    expect(MISSIONS.every((m) => m.place)).toBe(true);
  });

  it('puts the first game’s two wars after them, each with its own numbers', () => {
    expect(MISSIONS.slice(18).map((m) => m.id)).toEqual([...clones.missions, ...empire.missions].map((m) => m.id));
    expect([clones.missions.length, empire.missions.length, new Set(MISSIONS.map((m) => m.id)).size]).toEqual([7, 9, 34]);
    expect(['bf2_geo1', 'bf2_hot1', 'bf1_nab1', 'tat1', 'bf1_end1'].map((id) => [storyOf(id).id, missionNumber(id)]))
      .toEqual([['rise', 0], ['rise', 17], ['clones', 1], ['empire', 1], ['empire', 9]]);
  });

  it('goes on in each story by itself', () => {
    const done = ['bf2_geo1', 'bf2_myg1', 'bf1_nab1'];
    expect([rise, clones, empire].map((story) => next(done, done, story))).toEqual(['bf2_spa2', 'bf1_nab2', 'tat1']);
    expect(next(['bf1_nab1'])).toBe('bf2_geo1');
    expect(next(clones.missions.slice(1).map((m) => m.id), [], clones)).toBe('bf1_nab1');
    expect(next(clones.missions.map((m) => m.id), [], clones)).toBeUndefined();
  });

  it('counts a mission as finished once it was won, however old the win', () => {
    const match = (map, result, mode = 'campaign') => ({ mode, map, result });
    expect(storyProgress({
      recent: [match('bf2_geo1', 'won'), match('bf2_myg1', 'lost'), match('bf2_hot1', 'won', 'con'), match('bf2_unknown', 'won')],
      best_by_map: [match('bf2_fel1', 'won'), match('bf2_spa2', null), match('bf2_geo1', 'won')],
    })).toEqual({ done: new Set(['bf2_geo1', 'bf2_fel1']), played: new Set(['bf2_geo1', 'bf2_myg1', 'bf2_spa2', 'bf2_fel1']) });
    expect(storyProgress({})).toEqual({ done: new Set(), played: new Set() });
  });

  it('goes on after the furthest finished mission', () => {
    expect(next([])).toBe('bf2_geo1');
    expect(next(['bf2_geo1'])).toBe('bf2_myg1');
    expect(next(['bf2_myg1'])).toBe('bf2_spa2');
    expect(next(['bf2_geo1', 'bf2_fel1'])).toBe('bf2_spa3');
  });

  it('offers the training again until a mission past it was played', () => {
    expect(next([], ['bf2_geo1'])).toBe('bf2_geo1');
    expect(next([], ['bf2_fel1'])).toBe('bf2_myg1');
  });

  it('goes back to a gap after the last mission, but never to the training', () => {
    expect(next(ids.filter((id) => id !== 'bf2_kas2'))).toBe('bf2_kas2');
    expect(next(ids.slice(1))).toBeUndefined();
    expect(next(ids)).toBeUndefined();
  });
});
