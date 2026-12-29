import { describe, expect, it } from 'vitest';
import {
  GRKIT_CODE_MASK,
  GRKIT_CODE_SHIFT,
  GRKIT_CORRECTION_SHIFT,
  GRKIT_EV_SHIFT,
  GRKIT_GRAIN_LEVEL_SHIFT,
  GRKIT_ISO_SHIFT,
  GRKIT_LOOK_EFFECT,
  GRKIT_LOOK_OFF,
  GRKIT_METERING_SHIFT,
  GRKIT_MODE_SHIFT,
  GRKIT_MODULE_WORD,
  GRKIT_NATIVE_GRAIN_SHIFT,
  GRKIT_NATIVE_GRAIN_SIZE_SHIFT,
  GRKIT_ND_SHIFT,
  GRKIT_RECIPE_ID_KEY_BASE,
  GRKIT_RECIPE_IMPORTED_KEY,
  GRKIT_RECIPE_NAME_WORDS,
  GRKIT_RECIPE_SLOTS,
  GRKIT_RECIPE_WORDS,
  GRKIT_SETTINGS_WORD,
  GRKIT_STATE_MAX_BYTES,
  GRKIT_USED,
  encodeGrkitRecipesTxt,
  formatGrkitRecipesTxt,
  grkitEffectCode,
  grkitRecipeKey,
  grkitRecipeToRecipeV1,
  packGrkitWords,
  parseGrkitRecipesTxt,
  unpackGrkitWords,
  type GrkitRecipe,
} from '../src/core/grkit.ts';
import { RecipeV1Schema, STARTER_RECIPES, validateRecipeV1 } from '../src/core/recipeV1.ts';

describe('GRKit v1.6.0 bit-packed RECIPES.TXT encoder & parser', () => {
  it('matches upstream ahonn/grkit@v1.6.0 golden word layouts bit-for-bit', () => {
    const portra: GrkitRecipe = {
      name: 'Portra Days',
      family: 'gr3',
      look: { kind: 'effect', code: 0x1234, adjustments: [4, 5, 3, 4, 4, 4, 4, 8, 0] },
      grain: { level: 2, size: 0 },
      glow: { bloom: 1, halation: 3, halationColor: 2 },
      border: { style: 2, color: 1 },
      whiteBalance: { mode: 4, shiftBa: 17, shiftGm: 12, kelvin: 5500 },
      corrections: [2, null, 1, 0],
      exposure: { compensation: -2, isoLimit: 3200, metering: 'spot', nd: 'auto' },
      enabled: true,
      hidden: false,
      number: 0,
      id: 0,
    };

    const nega2: GrkitRecipe = {
      name: 'Nega 2',
      family: 'gr4',
      look: {
        kind: 'native',
        imageType: 6, // NegativeFilm
        levels: [6, 3, 4, 2, 4, 4, 5, 4, 7],
        tone: 0,
        intensity: 0,
        filter: 0,
        grainStrength: 2,
        grainSize: 1,
        solarization: 0,
      },
      grain: null,
      glow: null,
      border: { style: 0, color: null },
      whiteBalance: { mode: 14, shiftBa: 14, shiftGm: 14, kelvin: 3200 },
      corrections: [null, null, null, null],
      exposure: { compensation: null, isoLimit: null, metering: null, nd: null },
      enabled: true,
      hidden: false,
      number: 0,
      id: 0,
    };

    const solar: GrkitRecipe = {
      name: 'Solar',
      family: 'gr4Monochrome',
      look: {
        kind: 'native',
        imageType: 20, // MonochromeSolarization
        levels: [4, 4, 5, 4, 4, 4, 3, 4, 6],
        tone: 1,
        intensity: 0,
        filter: 0,
        grainStrength: 0,
        grainSize: 0,
        solarization: 2,
      },
      grain: { level: 4, size: 3 },
      glow: { bloom: 0, halation: 2, halationColor: null },
      border: null,
      whiteBalance: null,
      corrections: [0, 4, 0, 5],
      exposure: { compensation: null, isoLimit: null, metering: null, nd: null },
      enabled: true,
      hidden: false,
      number: 0,
      id: 0,
    };

    // Nega 2 assertions (crates/grkit-core/src/recipes/tests.rs)
    const w = packGrkitWords(nega2);
    expect(w[0]).toBe(GRKIT_USED | GRKIT_LOOK_OFF);
    expect(w[2] & 31).toBe(7);
    expect((w[2] >>> GRKIT_MODE_SHIFT) & 31).toBe(15);
    expect(w[3] & 1023).toBe(70);
    expect((w[3] >>> GRKIT_NATIVE_GRAIN_SHIFT) & 3).toBe(2);
    expect((w[3] >>> GRKIT_NATIVE_GRAIN_SIZE_SHIFT) & 3).toBe(1);
    expect(w[1] % 9).toBe(2); // (6 + 5) % 9 = 2
    expect(w[GRKIT_MODULE_WORD]).toBe(0);
    expect(w[GRKIT_SETTINGS_WORD]).toBe(0b0001);

    // Portra Days assertions
    const e = packGrkitWords(portra);
    expect(e[0] & 3).toBe(GRKIT_LOOK_EFFECT);
    expect((e[0] >>> GRKIT_CODE_SHIFT) & GRKIT_CODE_MASK).toBe(0x1234);
    expect((e[0] >>> GRKIT_GRAIN_LEVEL_SHIFT) & 7).toBe(2);
    expect((e[3] >>> GRKIT_CORRECTION_SHIFT) & 7).toBe(3);
    expect((e[3] >>> (GRKIT_CORRECTION_SHIFT + 3)) & 7).toBe(0);
    expect(e[GRKIT_MODULE_WORD] & 0x1ff).toBe(0b101_111_011);
    expect((e[GRKIT_MODULE_WORD] >>> GRKIT_EV_SHIFT) & 63).toBe(27);
    expect((e[GRKIT_MODULE_WORD] >>> GRKIT_ISO_SHIFT) & 63).toBe(16);
    expect((e[GRKIT_MODULE_WORD] >>> GRKIT_METERING_SHIFT) & 7).toBe(3);
    expect((e[GRKIT_MODULE_WORD] >>> GRKIT_ND_SHIFT) & 3).toBe(1);
    expect(e[GRKIT_SETTINGS_WORD]).toBe(0b11_0101);

    // Solar assertions
    const s = packGrkitWords(solar);
    expect(s[GRKIT_MODULE_WORD]).toBe(0b101_001);
    expect(s[GRKIT_SETTINGS_WORD]).toBe(0);

    // Exact round-trip through pack/unpack and RECIPES.TXT
    for (const r of [portra, nega2, solar]) {
      expect(unpackGrkitWords(r.name, r.family, packGrkitWords(r), r.id)).toEqual(r);
      const txt = formatGrkitRecipesTxt([r], r.family);
      expect(txt).toContain('\r\n');
      const parsed = parseGrkitRecipesTxt(txt, r.family);
      expect(parsed.invalidSlots).toHaveLength(0);
      expect(parsed.recipes).toEqual([r]);
    }
  });

  it('computes exact upstream state keys (991_000_000+ & 991_005_000+) and FNV-1a effect codes', () => {
    expect(grkitRecipeKey(2 * GRKIT_RECIPE_WORDS + 1)).toBe(991_000_102);
    expect(grkitRecipeKey(39 * GRKIT_RECIPE_WORDS)).toBe(991_000_039);
    expect(
      grkitRecipeKey(GRKIT_RECIPE_WORDS * GRKIT_RECIPE_SLOTS + 7 * GRKIT_RECIPE_NAME_WORDS + 3),
    ).toBe(991_005_307);
    const tail = GRKIT_RECIPE_WORDS * GRKIT_RECIPE_SLOTS + GRKIT_RECIPE_NAME_WORDS * GRKIT_RECIPE_SLOTS;
    expect(grkitRecipeKey(tail)).toBe(GRKIT_RECIPE_IMPORTED_KEY);
    expect(grkitRecipeKey(tail + 1 + 5)).toBe(GRKIT_RECIPE_ID_KEY_BASE + 5);

    // FNV-1a low 15 bits of "portra-400"
    let h = 0x811c9dc5;
    for (const b of new TextEncoder().encode('portra-400')) {
      h = Math.imul(h ^ b, 0x01000193) >>> 0;
    }
    expect(grkitEffectCode('portra-400')).toBe(h & 0x7fff);
  });

  it('omits zero words in CRLF pairs, preserves import hash, and enforces on-before-off ordering', () => {
    const rOff: GrkitRecipe = {
      name: 'OffOne',
      family: 'gr4',
      look: { kind: 'off' },
      grain: null,
      glow: null,
      border: null,
      whiteBalance: null,
      corrections: [null, null, null, null],
      exposure: { compensation: null, isoLimit: null, metering: null, nd: null },
      enabled: false,
      hidden: false,
      number: 0,
      id: 10,
    };
    const rOn: GrkitRecipe = { ...rOff, name: 'OnOne', enabled: true };
    const prev = `${GRKIT_RECIPE_IMPORTED_KEY}\r\n12345\r\n`;

    const txt = formatGrkitRecipesTxt([rOff, rOn], 'gr4', prev);
    expect(txt).toContain(`${GRKIT_RECIPE_IMPORTED_KEY}\r\n12345\r\n`);
    // Word 1..3 are zero so they must be omitted
    expect(txt).not.toContain('991000100\r\n');
    expect(txt).not.toContain('\r\n0\r\n');

    const parsed = parseGrkitRecipesTxt(txt, 'gr4');
    expect(parsed.importedHash).toBe(12345);
    expect(parsed.recipes.map((r) => r.name)).toEqual(['OnOne', 'OffOne']);
    expect(parsed.recipes[0].enabled).toBe(true);
    expect(parsed.recipes[1].enabled).toBe(false);
    // Duplicate IDs deduplicated: first keeps 10, second drops to 0
    expect(new Set(parsed.recipes.map((r) => r.id))).toEqual(new Set([10, 0]));
  });

  it('round-trips RecipeV1 including WB shift 0..28 boundaries and Kelvin', () => {
    const recipe = RecipeV1Schema.parse({
      ...STARTER_RECIPES[0],
      id: 'rt-1',
      name: 'Daylight Slide',
      look: {
        ...STARTER_RECIPES[0].look,
        effect: 'Positive Film',
        saturation: 2,
        hue: -1,
        highLowKey: 1,
        contrast: 2,
        contrastHighlight: -2,
        contrastShadow: 1,
        sharpness: 0,
        shading: -1,
        clarity: -1,
        grain: 'Medium',
      },
      wb: {
        mode: 'Color Temp',
        kelvin: 5200,
        shift: { a: -14, g: 14 },
      },
    });

    const encoded = encodeGrkitRecipesTxt([recipe], 'gr4');
    expect(encoded.warnings).toHaveLength(0);
    expect(encoded.byteLength).toBeGreaterThan(0);
    expect(encoded.byteLength).toBeLessThanOrEqual(GRKIT_STATE_MAX_BYTES);

    const parsed = parseGrkitRecipesTxt(encoded.content, 'gr4');
    expect(parsed.recipes).toHaveLength(1);
    expect(parsed.recipes[0].whiteBalance).toEqual({
      mode: 14,
      shiftBa: 0,
      shiftGm: 28,
      kelvin: 5200,
    });

    const back = grkitRecipeToRecipeV1(parsed.recipes[0]);
    expect(validateRecipeV1(back).ok).toBe(true);
    expect(back.name).toBe('Daylight Slide');
    expect(back.look.effect).toBe('Positive Film');
    expect(back.look.saturation).toBe(2);
    expect(back.look.clarity).toBe(-1);
    expect(back.look.grain).toBe('Medium');
    expect(back.wb.mode).toBe('Color Temp');
    expect(back.wb.kelvin).toBe(5200);
    expect(back.wb.shift).toEqual({ a: -14, g: 14 });
  });

  it('generates distinct IDs for duplicate-named, unnamed, and re-imported GRKit recipes', () => {
    const base: GrkitRecipe = {
      name: 'Street',
      family: 'gr4',
      look: {
        kind: 'native',
        imageType: 5,
        levels: [4, 4, 4, 5, 4, 4, 4, 4, 4],
        tone: 0,
        intensity: 0,
        filter: 0,
        grainStrength: 0,
        grainSize: 0,
        solarization: 0,
      },
      grain: null,
      glow: null,
      border: null,
      whiteBalance: { mode: 0, shiftBa: 14, shiftGm: 14, kelvin: 5500 },
      corrections: [null, null, null, null],
      exposure: { compensation: null, isoLimit: null, metering: null, nd: null },
      enabled: true,
      hidden: false,
      number: 0,
      id: 0,
    };

    const street1 = grkitRecipeToRecipeV1(base);
    const street2 = grkitRecipeToRecipeV1(base);
    const unnamed1 = grkitRecipeToRecipeV1({ ...base, name: '' });
    const unnamed2 = grkitRecipeToRecipeV1({ ...base, name: '' });

    const ids = [street1.id, street2.id, unnamed1.id, unnamed2.id];
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(80);
    }
  });
});
