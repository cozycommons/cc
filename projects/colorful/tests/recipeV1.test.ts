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
    expect(canonical).toBe('{"camera":"ricoh-gr4","look":{"effect":"Positive Film","saturation":2},"wb":{"mode":"Daylight"}}');
    expect(fingerprintRecipe(base)).toBe(fingerprintRecipe(renamed));

    // Adding a non-zero shift includes only that non-zero axis
    const shifted: RecipeV1 = {
      ...base,
      wb: { mode: 'Daylight', kelvin: null, shift: { a: 3, g: 0 } },
    };
    expect(canonicalRecipePayload(shifted)).toBe(
      '{"camera":"ricoh-gr4","look":{"effect":"Positive Film","saturation":2},"wb":{"mode":"Daylight","shift":{"a":3}}}',
    );
    expect(fingerprintRecipe(shifted)).not.toBe(fingerprintRecipe(base));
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
