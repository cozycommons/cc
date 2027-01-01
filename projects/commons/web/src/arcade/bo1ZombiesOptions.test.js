import { describe, expect, it, vi } from 'vitest';
import {
  ZOMBIES_RULES,
  appendRulesParam,
  customStandingNote,
  loadZombiesRules,
  normalizeRules,
  readActiveRules,
  ruleCommands,
  rulesFromParams,
  saveZombiesRules,
  summarizeRules,
  supportsZombiesOptions,
} from '../../../backend/arcade/bo1_web/zombies-options.mjs';

function fakeDvars(values = {}) {
  let buf = '';
  let last = '';
  return {
    _rex_bo1_cmd_char(code) { buf = code === 0 ? '' : buf + String.fromCharCode(code); },
    _rex_bo1_dvar_query() { last = String(values[buf] ?? ''); buf = ''; return last.length; },
    _rex_bo1_dvar_char(i) { return last.charCodeAt(i) || 0; },
  };
}

describe('Black Ops Zombies custom rules', () => {
  it('applies only to Classic Zombies maps and excludes Dead Ops Arcade', () => {
    expect(supportsZombiesOptions('zombie_theater')).toBe(true);
    expect(supportsZombiesOptions('zombie_pentagon')).toBe(true);
    expect(supportsZombiesOptions('zombietron')).toBe(false);
    expect(supportsZombiesOptions('mp_nuked')).toBe(false);
  });

  it('offers only the six stock rules and round-trips them through URL params', () => {
    expect(ZOMBIES_RULES.map((r) => r.key)).toEqual([
      'round5', 'headshotsOnly', 'noPowerups', 'doublePoints', 'oneHitDown', 'freeDoors',
    ]);
    expect(normalizeRules(['freeDoors', 'bogus', 'round5', 'freeDoors'])).toEqual(['round5', 'freeDoors']);
    expect(normalizeRules(['round5'], 'zombietron')).toEqual([]);

    const standard = appendRulesParam(new URLSearchParams('mode=zm'), [], 'zombie_theater');
    expect(standard.toString()).toBe('mode=zm');
    const custom = appendRulesParam(new URLSearchParams('mode=zm'), ['freeDoors', 'round5'], 'zombie_theater');
    expect(custom.get('rules')).toBe('round5,freeDoors');
    expect(rulesFromParams(custom, 'zombie_theater')).toEqual(['round5', 'freeDoors']);
    expect(rulesFromParams(custom, 'zombietron')).toEqual([]);
  });

  it('sets all six rules on or off so normal games reset every dvar', () => {
    expect(ruleCommands([], 'zombie_theater')).toEqual([
      'set mutator_quickStart 0',
      'set mutator_headshotsOnly 0',
      'set mutator_noPowerups 0',
      'set mutator_doubleMoney 0',
      'set mutator_susceptible 0',
      'set zombie_unlock_all 0',
    ]);
    expect(ruleCommands(['round5', 'headshotsOnly', 'freeDoors'], 'zombie_theater')).toEqual([
      'set mutator_quickStart 1',
      'set mutator_headshotsOnly 1',
      'set mutator_noPowerups 0',
      'set mutator_doubleMoney 0',
      'set mutator_susceptible 0',
      'set zombie_unlock_all 1',
    ]);
    expect(ruleCommands(['round5'], 'zombietron')).toEqual(ruleCommands([], 'zombie_theater'));
  });

  it('reads active rules back from the running game dvars', () => {
    expect(readActiveRules({}, 'zombie_theater')).toBeNull();
    expect(readActiveRules({}, 'zombietron')).toEqual([]);
    const game = fakeDvars({
      mutator_quickStart: '0',
      mutator_headshotsOnly: '1',
      mutator_doubleMoney: '1',
      zombie_unlock_all: '2',
    });
    expect(readActiveRules(game, 'zombie_theater')).toEqual(['headshotsOnly', 'doublePoints', 'freeDoors']);
    expect(readActiveRules(fakeDvars(), 'zombie_theater')).toEqual([]);
  });

  it('formats standing notes, caps summaries at 64 chars, and persists in storage', () => {
    expect(customStandingNote([])).toBe('');
    expect(customStandingNote(['round5', 'oneHitDown'])).toBe(
      'Custom game (Start at round 5, One-hit down), so this game is not counted as a best round.',
    );
    const allSummary = summarizeRules(ZOMBIES_RULES.map((r) => r.key));
    expect(allSummary.length).toBeLessThanOrEqual(64);
    expect(allSummary.endsWith('…')).toBe(true);

    const store = new Map();
    const storage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    };
    saveZombiesRules(['noPowerups', 'freeDoors'], storage);
    expect(loadZombiesRules(storage)).toEqual(['noPowerups', 'freeDoors']);
    saveZombiesRules([], storage);
    expect(store.size).toBe(0);
    expect(loadZombiesRules(storage)).toEqual([]);
  });

  it('plays without kept rules in a browser that keeps nothing', () => {
    const blocked = vi.spyOn(globalThis, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
    expect(loadZombiesRules()).toEqual([]);
    expect(saveZombiesRules(['freeDoors'])).toEqual(['freeDoors']);
    blocked.mockRestore();
  });
});
