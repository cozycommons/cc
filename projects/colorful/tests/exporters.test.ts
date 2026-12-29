import { describe, expect, it } from 'vitest';
import {
  exportGrkitRecipesTxt,
  exportRecipeJson,
  formatMenuEntryCard,
  formatWbShiftText,
} from '../src/core/exporters.ts';
import { STARTER_RECIPES, fingerprintRecipe, validateRecipeV1 } from '../src/core/recipeV1.ts';

describe('GRKit v1.6.0 RECIPES.TXT, Menu Card, and JSON exporters', () => {
  it('encodes Ricoh recipes into GRKit RECIPES.TXT with fingerprint and warns on Fuji mapping', () => {
    const ricohOnly = exportGrkitRecipesTxt([STARTER_RECIPES[0], STARTER_RECIPES[1]]);
    expect(ricohOnly.exportedCount).toBe(2);
    expect(ricohOnly.warnings).toHaveLength(0);
    expect(ricohOnly.content).toContain('; GRKit v1.6.0 RECIPES.TXT');
    expect(ricohOnly.content).toContain('[Recipe 1]');
    expect(ricohOnly.content).toContain('Name=Clean Daylight Positive');
    expect(ricohOnly.content).toContain('ImageControl=Positive Film');
    expect(ricohOnly.content).toContain('WBShift=A2,G1');
    expect(ricohOnly.content).toContain(`Fingerprint=${fingerprintRecipe(STARTER_RECIPES[0])}`);
    expect(ricohOnly.content).toContain('[Recipe 2]');
    expect(ricohOnly.content).toContain('Name=Soft Street Negative');
    expect(ricohOnly.content).toContain('WBShift=B1,M2');

    const withFuji = exportGrkitRecipesTxt([STARTER_RECIPES[2]]);
    expect(withFuji.exportedCount).toBe(1);
    expect(withFuji.warnings).toHaveLength(1);
    expect(withFuji.warnings[0]).toContain('Fujifilm X100V');
  });

  it('formats a clean printable Menu Entry Card and round-trips RecipeV1 JSON', () => {
    const card = formatMenuEntryCard(STARTER_RECIPES[2]);
    expect(card.cameraLabel).toBe('Fujifilm X100V');
    expect(card.fingerprint).toBe(fingerprintRecipe(STARTER_RECIPES[2]));
    expect(card.sections.map((s) => s.title)).toEqual(['Image Quality', 'White Balance', 'Verification']);
    expect(card.text).toContain('Neutral Chrome Everyday — Fujifilm X100V');
    expect(card.text).toContain('Classic Chrome');
    expect(card.text).toContain(card.fingerprint);
    expect(formatWbShiftText(STARTER_RECIPES[2])).toBe('R +2, B -1');

    const jsonStr = exportRecipeJson(STARTER_RECIPES[0]);
    const parsed: unknown = JSON.parse(jsonStr);
    const validated = validateRecipeV1(parsed);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.fingerprint).toBe(fingerprintRecipe(STARTER_RECIPES[0]));
    }
  });
});
