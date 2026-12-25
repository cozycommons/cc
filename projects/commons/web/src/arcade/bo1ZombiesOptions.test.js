import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ZOMBIES_OPTIONS,
  activeZombiesOptionLabels,
  appendOptionsParams,
  applyZombiesOptions,
  customStandingNote,
  isCustomZombiesGame,
  markCustomResult,
  normalizeZombiesOptions,
  optionsFromParams,
  queryDvar,
  sendCommand,
  setCheatsFlag,
  shouldRecordBest,
  summarizeZombiesOptions,
  supportsZombiesOptions,
  zombiesOptionCommands,
} from '../../../backend/arcade/bo1_web/zombies-options.mjs';

function fakeChannel(dvars = {}) {
  let buf = '';
  let lastQuery = '';
  const sent = [];
  const game = {
    _rex_bo1_cmd_char(code) {
      if (code === 0) {
        sent.push(buf);
        buf = '';
      } else {
        buf += String.fromCharCode(code);
      }
    },
    _rex_bo1_dvar_query() {
      lastQuery = String(dvars[buf] ?? '');
      buf = '';
      return lastQuery.length;
    },
    _rex_bo1_dvar_char(index) {
      return lastQuery.charCodeAt(index) || 0;
    },
  };
  return { game, sent };
}

describe('Black Ops Zombies custom options', () => {
  it('applies only to Classic Zombies maps and excludes Dead Ops Arcade', () => {
    expect(supportsZombiesOptions('zombie_theater')).toBe(true);
    expect(supportsZombiesOptions('zombie_pentagon')).toBe(true);
    expect(supportsZombiesOptions('zombietron')).toBe(false);
    expect(supportsZombiesOptions('mp_nuked')).toBe(false);
    expect(supportsZombiesOptions('')).toBe(false);
  });

  it('normalizes stock vs patched options and resolves conflicts', () => {
    expect(normalizeZombiesOptions({ startRound: 10, allPerks: true, startPoints: 2000 }, { patched: false })).toEqual({
      ...DEFAULT_ZOMBIES_OPTIONS,
    });
    expect(normalizeZombiesOptions({ startRound: 5, headshotsOnly: '1', noPerks: true, allPerks: true }, { patched: true })).toMatchObject({
      startRound: 5,
      headshotsOnly: true,
      noPerks: true,
      allPerks: false,
    });
    expect(normalizeZombiesOptions({ startRound: 20, startPoints: 5000, zombieSpeed: 'fast', roundLimit: 20 }, { patched: true })).toMatchObject({
      startRound: 20,
      startPoints: 5000,
      zombieSpeed: 'fast',
      roundLimit: 20,
    });
  });

  it('round-trips URL params without adding noise for standard games', () => {
    const standard = appendOptionsParams(new URLSearchParams('mode=zm&map=zombie_theater'), DEFAULT_ZOMBIES_OPTIONS);
    expect(standard.toString()).toBe('mode=zm&map=zombie_theater');
    expect(isCustomZombiesGame(optionsFromParams(standard))).toBe(false);

    const custom = appendOptionsParams(
      new URLSearchParams('mode=zm'),
      { startRound: 5, headshotsOnly: true, noPowerups: true, doublePoints: true, oneHitDown: true },
    );
    expect(custom.get('z_round')).toBe('5');
    expect(custom.get('z_hs')).toBe('1');
    expect(custom.get('z_nopower')).toBe('1');
    expect(custom.get('z_2x')).toBe('1');
    expect(custom.get('z_1hit')).toBe('1');
    expect(optionsFromParams(custom)).toMatchObject({
      startRound: 5,
      headshotsOnly: true,
      noPowerups: true,
      doublePoints: true,
      oneHitDown: true,
    });
  });

  it('emits reset commands for standard games and exact mutators for custom games', () => {
    expect(zombiesOptionCommands(DEFAULT_ZOMBIES_OPTIONS, { includePatched: false })).toEqual([
      'set mutator_quickStart 0',
      'set mutator_headshotsOnly 0',
      'set mutator_noPowerups 0',
      'set mutator_doubleMoney 0',
      'set mutator_susceptible 0',
      'set mutator_noPerks 0',
      'set zombie_unlock_all 0',
    ]);

    const { game, sent } = fakeChannel({ mutator_headshotsOnly: '1' });
    applyZombiesOptions(game, { startRound: 5, headshotsOnly: true, noPowerups: true }, { includePatched: false });
    expect(sent).toContain('set mutator_quickStart 1');
    expect(sent).toContain('set mutator_headshotsOnly 1');
    expect(sent).toContain('set mutator_noPowerups 1');
    expect(sent).toContain('set mutator_doubleMoney 0');
    expect(queryDvar(game, 'mutator_headshotsOnly')).toBe('1');
    expect(sendCommand(null, 'set mutator_quickStart 1')).toBe(false);
  });

  it('sets bo1zm_start_round without mutator_quickStart for rounds 10 and 20', () => {
    const cmds = zombiesOptionCommands({ startRound: 20, startPoints: 2000, zombieSpeed: 'slow', roundLimit: 10 });
    expect(cmds).toContain('set mutator_quickStart 0');
    expect(cmds).toContain('set bo1zm_start_round 20');
    expect(cmds).toContain('set bo1zm_start_points 2000');
    expect(cmds).toContain('set bo1zm_zombie_speed -1');
    expect(cmds).toContain('set bo1zm_round_limit 10');
  });

  it('excludes custom games from best rounds while keeping match history and custom marker', () => {
    const facts = { kills: 42, extras: { points: 5400, players: 1, headshots: 30, downs: 1, revives: 0, round: 14 } };
    expect(shouldRecordBest(DEFAULT_ZOMBIES_OPTIONS)).toBe(true);
    expect(markCustomResult(facts, DEFAULT_ZOMBIES_OPTIONS)).toBe(facts);

    const customOpts = { startRound: 5, headshotsOnly: true, noPowerups: true };
    expect(shouldRecordBest(customOpts)).toBe(false);
    const marked = markCustomResult(facts, customOpts);
    expect(marked.extras.round).toBeUndefined();
    expect(marked.extras.custom).toBe(true);
    expect(marked.extras.last_round).toBe(14);
    expect(marked.extras.custom_rules).toBe('round 5, headshots only, no power-ups');
    expect(marked.extras.custom_rules.length).toBeLessThanOrEqual(64);
    expect(facts.extras.round).toBe(14);
    expect(customStandingNote(customOpts)).toContain('not counted as a best round');
  });

  it('caps custom_rules summary to 64 characters for backend validation', () => {
    const allOn = {
      startRound: 20,
      startPoints: 5000,
      zombieSpeed: 'fast',
      headshotsOnly: true,
      noPowerups: true,
      doublePoints: true,
      oneHitDown: true,
      noPerks: true,
      freeDoors: true,
      roundLimit: 20,
    };
    expect(activeZombiesOptionLabels(allOn).length).toBe(10);
    const summary = summarizeZombiesOptions(allOn);
    expect(summary.length).toBeLessThanOrEqual(64);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('writes sv_cheats byte in guest memory when needed', () => {
    const base = 0x835a0000;
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    const dvarAddr = base + 0x9000;
    view.setUint32(0x835a746c - base, dvarAddr);
    const game = { _rex_bo1_guest_ptr: (addr) => addr - base };

    expect(setCheatsFlag(game, true, () => bytes)).toBe(true);
    expect(bytes[dvarAddr + 24 - base]).toBe(1);
    expect(setCheatsFlag(game, false, () => bytes)).toBe(true);
    expect(bytes[dvarAddr + 24 - base]).toBe(0);
    expect(setCheatsFlag({}, true, () => bytes)).toBe(false);
  });
});
