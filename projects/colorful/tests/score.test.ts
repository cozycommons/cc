import { describe, expect, it } from 'vitest';
import { scoreRecipe } from '../src/core/score.ts';
import { RecipeV1Schema, STARTER_RECIPES } from '../src/core/recipeV1.ts';

describe('Physics-informed Skin / Sky / Versatility scorer & Fuji equivalence', () => {
  it('scores balanced neutral recipes high across daylight skin, indoor skin, and blue sky', () => {
    const clean = RecipeV1Schema.parse({
      ...STARTER_RECIPES[0],
      look: {
        ...STARTER_RECIPES[0].look,
        effect: 'Positive Film',
        saturation: 1,
        contrast: 1,
        contrastHighlight: -1,
        clarity: 0,
        sharpness: 0,
      },
      wb: { mode: 'Auto White Priority', kelvin: null, shift: { a: 0, g: 1 } },
    });

    const result = scoreRecipe(clean);
    expect(result.daylightSkin.score).toBeGreaterThanOrEqual(80);
    expect(result.indoorSkin.score).toBeGreaterThanOrEqual(80);
    expect(result.blueSky.score).toBeGreaterThanOrEqual(80);
    expect(result.warnings).toHaveLength(0);
    expect(result.fujiEquivalence.simulation).toBeTruthy();
    expect(result.fujiEquivalence.confidence).toBeGreaterThanOrEqual(0.45);
  });

  it('flags heavy-amber indoor skin traps and washed skies transparently', () => {
    const amberTrap = RecipeV1Schema.parse({
      ...STARTER_RECIPES[0],
      look: {
        ...STARTER_RECIPES[0].look,
        effect: 'Cinema (Yellow)',
        saturation: 3,
        clarity: 3,
        contrast: 3,
      },
      wb: { mode: 'Shade', kelvin: null, shift: { a: 12, g: -6 } },
    });

    const result = scoreRecipe(amberTrap);
    expect(result.indoorSkin.score).toBeLessThan(35);
    expect(result.blueSky.score).toBeLessThan(35);
    expect(result.warnings.some((w) => w.includes('INDOOR SKIN TRAP'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('WASHED SKY'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('HIGH-ISO GRIT'))).toBe(true);
  });

  it('handles monochrome recipes and native Fujifilm recipes cleanly', () => {
    const mono = RecipeV1Schema.parse({
      ...STARTER_RECIPES[0],
      look: { ...STARTER_RECIPES[0].look, effect: 'Hi-Contrast B&W', contrast: 2 },
    });
    const monoScore = scoreRecipe(mono);
    expect(monoScore.isMono).toBe(true);
    expect(monoScore.fujiEquivalence.simulation).toBe('ACROS');

    const fujiScore = scoreRecipe(STARTER_RECIPES[2]);
    expect(fujiScore.fujiEquivalence.simulation).toBe('Classic Chrome');
    expect(fujiScore.fujiEquivalence.confidence).toBe(1);
    expect(fujiScore.blueSky.score).toBeGreaterThan(70);
  });
});
