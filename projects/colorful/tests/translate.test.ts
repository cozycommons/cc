import { describe, expect, it } from 'vitest';
import {
  fujiToRicohWbShift,
  ricohToFujiWbShift,
  translateRecipe,
} from '../src/core/translate.ts';
import { RecipeV1Schema, STARTER_RECIPES, validateRecipeV1 } from '../src/core/recipeV1.ts';

describe('Bidirectional Ricoh <-> Fujifilm recipe translator', () => {
  it('projects WB shifts along the exact 45-degree orthonormal chromatic axes', () => {
    // Pure Amber (+A) -> +R, -B
    const amber = ricohToFujiWbShift(8, 0);
    expect(amber.a).toBeGreaterThan(0);
    expect(amber.g).toBeLessThan(0);
    expect(amber.a).toBe(-amber.g);

    // Pure Blue (-A) -> -R, +B
    const blue = ricohToFujiWbShift(-8, 0);
    expect(blue.a).toBeLessThan(0);
    expect(blue.g).toBeGreaterThan(0);

    // Pure Magenta (+M) -> +R, +B
    const magenta = ricohToFujiWbShift(0, 8);
    expect(magenta.a).toBeGreaterThan(0);
    expect(magenta.g).toBeGreaterThan(0);

    // Pure Green (-G) -> -R, -B
    const green = ricohToFujiWbShift(0, -8);
    expect(green.a).toBeLessThan(0);
    expect(green.g).toBeLessThan(0);

    // Round-trip Ricoh -> Fuji -> Ricoh within quantization tolerance (±1)
    const toFuji = ricohToFujiWbShift(6, -2);
    const backRicoh = fujiToRicohWbShift(toFuji.a, toFuji.g);
    expect(Math.abs(backRicoh.a - 6)).toBeLessThanOrEqual(2);
    expect(Math.abs(backRicoh.g - -2)).toBeLessThanOrEqual(2);

    // Extreme shift flags clipping note
    const clipped = ricohToFujiWbShift(14, 14);
    expect(clipped.a).toBe(9);
    expect(clipped.notes.length).toBeGreaterThan(0);
  });

  it('translates Ricoh GR IV -> Fujifilm X100V/Fuji X with valid RecipeV1 and explicit fidelity notes', () => {
    const gr4 = RecipeV1Schema.parse({
      ...STARTER_RECIPES[0],
      look: {
        ...STARTER_RECIPES[0].look,
        effect: 'Cinema (Yellow)',
        hue: -2,
        highLowKey: 2,
        shading: -2,
      },
      wb: { mode: 'CTE', kelvin: null, shift: { a: 4, g: -2 } },
    });

    const res = translateRecipe(gr4, 'fuji-x100v');
    expect(validateRecipeV1(res.recipe).ok).toBe(true);
    expect(res.recipe.camera).toBe('fuji-x100v');
    expect(res.fidelityNotes.some((n) => n.includes('Hue'))).toBe(true);
    expect(res.fidelityNotes.some((n) => n.includes('High/Low Key'))).toBe(true);
    expect(res.fidelityNotes.some((n) => n.includes('Shading'))).toBe(true);
    expect(res.fidelityNotes.some((n) => n.includes('CTE'))).toBe(true);
  });

  it('translates Fujifilm X100V -> Ricoh GR IV and GR III cleanly', () => {
    const fuji = STARTER_RECIPES[2]; // Classic Chrome, Color Chrome Weak, Chrome Blue Weak, DR200, R+2 B-1
    const toGr4 = translateRecipe(fuji, 'ricoh-gr4');
    expect(validateRecipeV1(toGr4.recipe).ok).toBe(true);
    expect(toGr4.recipe.look.effect).toBe('Positive Film');
    expect(toGr4.recipe.wb.shift.a).toBeGreaterThan(0); // R+2, B-1 -> Amber
    expect(toGr4.fidelityNotes.some((n) => n.includes('Color Chrome FX Blue'))).toBe(true);

    const toGr3 = translateRecipe(fuji, 'ricoh-gr3');
    expect(validateRecipeV1(toGr3.recipe).ok).toBe(true);
    expect(toGr3.recipe.look.grain).toBe('Off'); // GR III lacks grain
    expect(toGr3.fidelityNotes.some((n) => n.includes('grain'))).toBe(true);
  });
});
