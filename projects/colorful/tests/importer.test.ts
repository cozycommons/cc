import { describe, expect, it } from 'vitest';
import { encodeGrkitRecipesTxt, formatGrkitRecipesTxt, recipeV1ToGrkit } from '../src/core/grkit.ts';
import { importRecipesFromText } from '../src/core/importer.ts';
import { STARTER_RECIPES, toPortableRecipeV1, validateRecipeV1 } from '../src/core/recipeV1.ts';

describe('Multi-format Recipe Importer (JSON, TOML, web Label: value, GRKit TXT)', () => {
  it('imports single RecipeV1 JSON, portable colorful.recipe.v1 JSON, and { recipes: [...] } bundles', () => {
    const portable = toPortableRecipeV1(STARTER_RECIPES[0]);
    const singleRes = importRecipesFromText(JSON.stringify(portable));
    expect(singleRes.errors).toHaveLength(0);
    expect(singleRes.entries).toHaveLength(1);
    expect(singleRes.entries[0].format).toBe('recipe-v1-json');
    expect(validateRecipeV1(singleRes.entries[0].recipe).ok).toBe(true);
    expect(singleRes.entries[0].recipe.look.effect).toBe('Positive Film');
    expect(singleRes.entries[0].recipe.wb.shift).toEqual({ a: 2, g: -1 });

    const bundleRes = importRecipesFromText(JSON.stringify({ recipes: [STARTER_RECIPES[0], STARTER_RECIPES[2]] }));
    expect(bundleRes.errors).toHaveLength(0);
    expect(bundleRes.entries).toHaveLength(2);
  });

  it('parses pure-TS colorful TOML with [look], [wb], shift inline table, comments, and [[log]]', () => {
    const toml = `
# Synthetic test recipe
name = "Harbor Slide"
camera = "ricoh-gr4"
notes = "Clean coastal daylight"

[look]
image_control = "Positive Film"
saturation = 2
key = 1
contrast = 1
contrast_highlight = -2
clarity = -1
grain = "On"
grain_strength = 2

[wb]
mode = "Daylight"
shift = { a_b = 3, g_m = -2 }

[[log]]
date = 2026-12-01
rating = 5
text = "Clean sky and neutral faces"
`;
    const res = importRecipesFromText(toml, 'harbor-slide.toml');
    expect(res.errors).toHaveLength(0);
    expect(res.entries).toHaveLength(1);
    const r = res.entries[0].recipe;
    expect(res.entries[0].format).toBe('colorful-toml');
    expect(validateRecipeV1(r).ok).toBe(true);
    expect(r.name).toBe('Harbor Slide');
    expect(r.camera).toBe('ricoh-gr4');
    expect(r.look.effect).toBe('Positive Film');
    expect(r.look.saturation).toBe(2);
    expect(r.look.highLowKey).toBe(1);
    expect(r.look.contrastHighlight).toBe(-2);
    expect(r.look.grain).toBe('Medium');
    expect(r.wb.mode).toBe('Daylight');
    expect(r.wb.shift).toEqual({ a: 3, g: -2 });
  });

  it('parses pasted Fuji X and Ricoh GR Label: value web recipes', () => {
    const fujiText = `
Coastal Chrome
Film Simulation: Classic Chrome
Dynamic Range: DR200
Grain Effect: Weak, Small
Color Chrome Effect: Strong
Color Chrome FX Blue: Weak
White Balance: 5200K, +2 Red & -4 Blue
Highlight: -1
Shadow: +1
Color: -1
Sharpness: 0
Clarity: +2
`;
    const fujiRes = importRecipesFromText(fujiText);
    expect(fujiRes.errors).toHaveLength(0);
    expect(fujiRes.entries).toHaveLength(1);
    const fr = fujiRes.entries[0].recipe;
    expect(validateRecipeV1(fr).ok).toBe(true);
    expect(fr.name).toBe('Coastal Chrome');
    expect(fr.camera).toBe('fuji-x');
    expect(fr.look.effect).toBe('Classic Chrome');
    expect(fr.look.grain).toBe('Weak Small');
    expect(fr.look.chromeEffect).toBe('Strong');
    expect(fr.look.chromeBlue).toBe('Weak');
    expect(fr.wb.mode).toBe('Kelvin');
    expect(fr.wb.kelvin).toBe(5200);
    expect(fr.wb.shift).toEqual({ a: 2, g: -4 });

    const ricohText = `
Image Control: Negative Film
Saturation: +1
High/Low Key: +2
Contrast: -1
Contrast (Highlight): -2
Contrast (Shadow): +1
White Balance: Daylight, A4 G2
`;
    const ricohRes = importRecipesFromText(ricohText);
    expect(ricohRes.errors).toHaveLength(0);
    const rr = ricohRes.entries[0].recipe;
    expect(validateRecipeV1(rr).ok).toBe(true);
    expect(rr.camera).toBe('ricoh-gr4');
    expect(rr.look.effect).toBe('Negative Film');
    expect(rr.look.highLowKey).toBe(2);
    expect(rr.wb.shift).toEqual({ a: 4, g: -2 });
  });

  it('imports GRKit v1.6.0 RECIPES.TXT back into RecipeV1', () => {
    const grkit = encodeGrkitRecipesTxt([STARTER_RECIPES[0]], 'gr4');
    const imported = importRecipesFromText(grkit.content, 'RECIPES.TXT');
    expect(imported.errors).toHaveLength(0);
    expect(imported.entries).toHaveLength(1);
    expect(imported.entries[0].format).toBe('grkit-txt');
    expect(imported.entries[0].recipe.look.effect).toBe('Positive Film');
    expect(imported.entries[0].recipe.wb.shift).toEqual({ a: 2, g: -1 });
  });

  it('warns about custom .GRF looks mapped to Standard', () => {
    const { grkit } = recipeV1ToGrkit(STARTER_RECIPES[0], 'gr4');
    const text = formatGrkitRecipesTxt([{
      ...grkit, look: { kind: 'effect', code: 42, adjustments: [4, 4, 4, 4, 4, 4, 4, 4, 4] },
    }]);
    const { entries } = importRecipesFromText(text, 'RECIPES.TXT');
    expect(entries[0].recipe.look.effect).toBe('Standard');
    expect(entries[0].warnings[0]).toMatch(/\.GRF.*mapped to "Standard"/);
  });

  it('rejects prototype-polluting TOML section names and keys without mutating Object.prototype', () => {
    const poisonedSamples = [
      `name = "Evil"\ncamera = "ricoh-gr4"\n[__proto__]\npolluted = "yes"\n[look]\nimage_control = "Positive Film"\n`,
      `name = "Evil"\ncamera = "ricoh-gr4"\n[constructor.prototype]\npolluted = "yes"\n[look]\nimage_control = "Positive Film"\n`,
      `name = "Evil"\ncamera = "ricoh-gr4"\n[look]\nimage_control = "Positive Film"\nprototype = "bad"\n`,
      `name = "Evil"\ncamera = "ricoh-gr4"\n[look]\nimage_control = "Positive Film"\nconstructor = "bad"\n`,
      `name = "Evil"\ncamera = "ricoh-gr4"\n[look]\nimage_control = "Positive Film"\n[wb]\nmode = "Daylight"\nshift = { __proto__ = 1, a_b = 2 }\n`,
    ];
    for (const sample of poisonedSamples) {
      const res = importRecipesFromText(sample, 'evil.toml');
      expect(res.entries).toHaveLength(0);
      expect(res.errors.length).toBeGreaterThan(0);
      expect(res.errors[0]).toMatch(/Disallowed TOML key/);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
  });

  it('imports TOML whose first line is a section header such as [look] instead of treating it as JSON', () => {
    const sectionFirstToml = `[look]
image_control = "Negative Film"
saturation = 1
contrast = 2

[wb]
mode = "Daylight"
shift = { a_b = 3, g_m = -1 }
`;
    for (const filename of ['section-first.toml', undefined]) {
      const res = importRecipesFromText(sectionFirstToml, filename);
      expect(res.errors).toHaveLength(0);
      expect(res.entries).toHaveLength(1);
      expect(res.entries[0].format).toBe('colorful-toml');
      expect(res.entries[0].recipe.look.effect).toBe('Negative Film');
      expect(res.entries[0].recipe.look.saturation).toBe(1);
      expect(res.entries[0].recipe.wb.shift).toEqual({ a: 3, g: -1 });
    }

    const spacedSectionToml = `[ look ]
image_control = "Positive Film"
[ wb ]
mode = "Shade"
`;
    const spacedRes = importRecipesFromText(spacedSectionToml);
    expect(spacedRes.errors).toHaveLength(0);
    expect(spacedRes.entries).toHaveLength(1);
    expect(spacedRes.entries[0].recipe.look.effect).toBe('Positive Film');
  });
});
