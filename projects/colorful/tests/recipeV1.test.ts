import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CAMERAS,
  STARTER_RECIPES,
  adaptRecipeToCamera,
  canonicalRecipePayload,
  checkCameraCompatibility,
  fingerprintRecipe,
  isRecipeFingerprint,
  validateRecipeV1,
  type RecipeV1,
} from '../src/core/recipeV1.ts';

describe('RecipeV1 contract, canonicalization, and fingerprinting', () => {
  it('validates all 3 original starter recipes and produces deterministic rv1 fingerprints', () => {
    expect(STARTER_RECIPES).toHaveLength(3);

    const seen = new Set<string>();
    for (const recipe of STARTER_RECIPES) {
      const result = validateRecipeV1(recipe);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;

      const fp = fingerprintRecipe(recipe);
      expect(isRecipeFingerprint(fp)).toBe(true);
      expect(fp).toBe(result.fingerprint);
      expect(seen.has(fp)).toBe(false);
      seen.add(fp);

      // Cross-verify our synchronous pure-TS SHA-256 against Node crypto
      const canonical = canonicalRecipePayload(recipe);
      const nodeExpected = `rv1:${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
      expect(fp).toBe(nodeExpected);
    }
  });

  it('omits zero numbers, Off strings, null kelvin, and zero WB shifts in canonical JSON', () => {
    const base: RecipeV1 = {
      schemaVersion: 1,
      id: 'r-a',
      name: 'Alpha Name',
      camera: 'ricoh-gr4',
      notes: 'Note A',
      tags: ['a'],
      look: {
        effect: 'Positive Film',
        saturation: 2,
        hue: 0,
        highLowKey: 0,
        contrast: 0,
        contrastHighlight: 0,
        contrastShadow: 0,
        sharpness: 0,
        shading: 0,
        clarity: 0,
        exposureBias: 0,
        grain: 'Off',
        toning: 'Off',
        filterEffect: 'Off',
        chromeEffect: 'Off',
        chromeBlue: 'Off',
        dynamicRange: 'Off',
      },
      wb: {
        mode: 'Daylight',
        kelvin: null,
        shift: { a: 0, g: 0 },
      },
    };

    const renamed: RecipeV1 = {
      ...base,
      id: 'r-b',
      name: 'Different Name Entirely',
      notes: 'Different note',
      tags: ['z'],
    };

    const canonical = canonicalRecipePayload(base);
    expect(canonical).toBe('{"camera":"ricoh-gr4","look":{"image_control":"Positive Film","saturation":2},"wb":{"mode":"Daylight"}}');
    expect(fingerprintRecipe(base)).toBe(fingerprintRecipe(renamed));

    // Adding a non-zero shift includes only that non-zero axis
    const shifted: RecipeV1 = {
      ...base,
      wb: { mode: 'Daylight', kelvin: null, shift: { a: 3, g: 0 } },
    };
    expect(canonicalRecipePayload(shifted)).toBe(
      '{"camera":"ricoh-gr4","look":{"image_control":"Positive Film","saturation":2},"wb":{"mode":"Daylight","shift":{"a_b":3}}}',
    );
    expect(fingerprintRecipe(shifted)).not.toBe(fingerprintRecipe(base));
  });

  it('matches cross-repo Python colorful & local-photo-cull golden rv1 fingerprints bit-for-bit', () => {
    expect(
      fingerprintRecipe({
        camera: 'ricoh-gr4',
        look: {
          contrast: 1,
          contrast_shadow: -2,
          grain: 'On',
          grain_size: 2,
          grain_strength: 1,
          highlight_correction: 'Off',
          image_control: 'Cinema (Yellow)',
          saturation: 2,
          shadow_correction: 'Medium',
          sharpness: 0,
          toning: '2',
        },
        wb: { mode: 'Daylight', shift: { a_b: 4, g_m: -2 } },
      }),
    ).toBe('rv1:ee358839e7c77e79');

    expect(
      fingerprintRecipe({
        camera: 'ricoh-gr3',
        look: {
          clarity: 2,
          contrast: 3,
          contrast_highlight: -1,
          contrast_shadow: 2,
          filter_effect: 'Red',
          grain: '2',
          image_control: 'Hard Monotone',
          key: -1,
          peripheral_correction: 'On',
          toning: 'Off',
        },
        wb: { mode: 'Color Temperature', kelvin: 5200, shift: { a_b: -3, g_m: 1 } },
      }),
    ).toBe('rv1:2740496dba6c78bb');

    expect(
      fingerprintRecipe({
        camera: 'fuji-x100v',
        look: {
          clarity: 2,
          color: -1,
          color_chrome: 'Strong',
          color_chrome_blue: 'Off',
          dynamic_range: 'DR200',
          film_simulation: 'Classic Chrome',
          grain_roughness: 'Weak',
          grain_size: 'Small',
          high_iso_nr: -4,
          highlight: -1.5,
          shadow: 0.5,
          sharpness: 0,
        },
        wb: { mode: 'Kelvin', kelvin: 5600, shift: { b: -3, r: 2 } },
      }),
    ).toBe('rv1:16afbc33345e8620');
  });

  it('rejects unsupported effects, out-of-range WB shifts, and missing Kelvin on manual temp WB', () => {
    const badEffect = validateRecipeV1({
      ...STARTER_RECIPES[0],
      camera: 'ricoh-gr3',
      look: { ...STARTER_RECIPES[0].look, effect: 'Cinema (Yellow)' },
    });
    expect(badEffect.ok).toBe(false);

    const badShift = validateRecipeV1({
      ...STARTER_RECIPES[2],
      camera: 'fuji-x100v',
      wb: { mode: 'Auto', kelvin: null, shift: { a: 12, g: 0 } },
    });
    expect(badShift.ok).toBe(false);

    const missingKelvin = validateRecipeV1({
      ...STARTER_RECIPES[0],
      wb: { mode: 'Color Temp', kelvin: null, shift: { a: 0, g: 0 } },
    });
    expect(missingKelvin.ok).toBe(false);
  });

  it('reports cross-camera compatibility accurately and adapts recipes cleanly', () => {
    const gr4Cinema: RecipeV1 = {
      ...STARTER_RECIPES[0],
      camera: 'ricoh-gr4',
      look: {
        ...STARTER_RECIPES[0].look,
        effect: 'Cinema (Yellow)',
        grain: 'Medium',
        highLowKey: 2,
      },
      wb: { mode: 'CTE', kelvin: null, shift: { a: 12, g: -11 } },
    };

    const vsGr3 = checkCameraCompatibility(gr4Cinema, 'ricoh-gr3');
    expect(vsGr3.compatible).toBe(false);
    expect(vsGr3.status).toBe('incompatible');
    expect(vsGr3.issues.some((i) => i.field === 'look.effect')).toBe(true);
    expect(vsGr3.issues.some((i) => i.field === 'look.grain')).toBe(true);

    const vsFuji = checkCameraCompatibility(gr4Cinema, 'fuji-x100v');
    expect(vsFuji.compatible).toBe(false);
    expect(vsFuji.issues.some((i) => i.field === 'wb.shift.a')).toBe(true);
    expect(vsFuji.issues.some((i) => i.field === 'look.highLowKey')).toBe(true);

    const adapted = adaptRecipeToCamera(gr4Cinema, 'fuji-x100v');
    const validated = validateRecipeV1(adapted);
    expect(validated.ok).toBe(true);
    expect(adapted.wb.shift.a).toBeLessThanOrEqual(CAMERAS['fuji-x100v'].wbShiftRange.a.max);
    expect(adapted.wb.shift.g).toBeGreaterThanOrEqual(CAMERAS['fuji-x100v'].wbShiftRange.g.min);
  });
});
