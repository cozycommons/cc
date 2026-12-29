import { describe, expect, it } from 'vitest';
import {
  exportGrkitRecipesTxt,
  exportRecipeJson,
  formatMenuEntryCard,
  formatWbShiftText,
} from '../src/core/exporters.ts';
import { parseGrkitRecipesTxt } from '../src/core/grkit.ts';
import { STARTER_RECIPES, fingerprintRecipe, validateRecipeV1 } from '../src/core/recipeV1.ts';

describe('GRKit v1.6.0 RECIPES.TXT, Menu Card, and JSON exporters', () => {
  it('encodes Ricoh recipes into real GRKit v1.6.0 bit-packed RECIPES.TXT and warns on Fuji mapping', () => {
    const ricohOnly = exportGrkitRecipesTxt([STARTER_RECIPES[0], STARTER_RECIPES[1]], 'gr4');
    expect(ricohOnly.exportedCount).toBe(2);
    expect(ricohOnly.content).toContain('991000000\r\n');
    expect(ricohOnly.content).toContain('991005000\r\n');
    expect(ricohOnly.content).not.toContain('[Recipe 1]');

    const parsed = parseGrkitRecipesTxt(ricohOnly.content, 'gr4');
    expect(parsed.recipes).toHaveLength(2);
    expect(parsed.recipes[0].name).toBe('Clean Daylight P');
    expect(parsed.recipes[1].name).toBe('Soft Street Nega');

    const withFuji = exportGrkitRecipesTxt([STARTER_RECIPES[2]], 'gr4');
    expect(withFuji.exportedCount).toBe(1);
    expect(withFuji.warnings.some((w) => w.includes('Fujifilm X100V'))).toBe(true);
    expect(parseGrkitRecipesTxt(withFuji.content, 'gr4').recipes).toHaveLength(1);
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
