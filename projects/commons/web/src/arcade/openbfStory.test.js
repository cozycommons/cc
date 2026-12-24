import { describe, expect, it } from 'vitest';
import { MISSIONS, nextMission, storyProgress } from './openbfStory.js';

const ids = MISSIONS.map((m) => m.id);
const next = (done, played = done) => nextMission({ done: new Set(done), played: new Set(played) })?.id;

describe('Battlefront story', () => {
  it('lists the 18 missions in the engine’s order, each on its own map', () => {
    expect(ids).toEqual([
      'geo1', 'myg1', 'spa2', 'fel1', 'spa3', 'kas2', 'uta1', 'cor1', 'nab2', 'spa4', 'mus1', 'kam1', 'dea1', 'pol1', 'tan1', 'spa1', 'yav1', 'hot1',
    ].map((map) => `bf2_${map}`));
    expect(new Set(MISSIONS.map((m) => m.label)).size).toBe(18);
    expect(MISSIONS.every((m) => m.place)).toBe(true);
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
