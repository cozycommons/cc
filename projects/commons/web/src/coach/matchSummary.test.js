// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { biggestMechanicGap, headlinePills, matchTakeaway } from './matchSummary.js';

const metric = (key, you, lobby, evidence, p, better = 'lower', unit = '°') => ({
  key, label: key, unit, better, you, lobby: [0, lobby, 0], evidence, p, fix: `fix ${key}`,
});

const mechanics = {
  duels: { you: [8, 20], lobby: [120, 200], evidence: 'solid', p: 0.01 },
  metrics: [
    metric('h', 6.7, 4.4, 'leaning', 0.07),
    metric('react', 450, 370, 'solid', 0.02, 'lower', 'ms'),
    metric('peek_speed', 5.0, 3.4, 'solid', 0.001, 'lower', 'm/s'),
    metric('first_err', 2.0, 1.5, 'early call', 0.4),
    metric('kill_time', 450, 330, 'leaning', 0.2, 'lower', 'ms'),
  ],
};

describe('match summary', () => {
  it('picks the most significant gap you trail on, ignoring peek speed and early calls', () => {
    expect(biggestMechanicGap(mechanics).key).toBe('react');
    expect(biggestMechanicGap({ metrics: [metric('h', 3, 4.4, 'solid', 0.01)] })).toBeNull();
  });

  it('shows duels and kill time pills toned by evidence', () => {
    expect(headlinePills(mechanics)).toEqual([
      expect.objectContaining({ key: 'duels', text: '8/20 duels', tone: 'warn' }),
      expect.objectContaining({ key: 'kill_time', text: '450 ms to kill', tone: 'warn' }),
    ]);
    expect(headlinePills(undefined)).toEqual([]);
  });

  it('puts flash-then-died first, then the mechanics gap with its fix', () => {
    expect(matchTakeaway({ study_summary_json: { flash_peeks: 2, mechanics } }).text).toMatch(/2 times within 2 s/);
    expect(matchTakeaway({ study_summary_json: { mechanics } }).text).toBe('react: you 450 ms, lobby 370 ms. fix react');
    expect(matchTakeaway({ study_summary_json: { fights_count: 5, flashes_thrown: 3 } }).text).toBe('5 duels and 3 flashes to review.');
  });
});
