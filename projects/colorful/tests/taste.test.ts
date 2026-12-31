import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TASTE_AXES,
  describeTaste,
  diffRecipes,
  extractTasteFeatures,
  findNearestRecipes,
  isMonoRecipe,
  tasteDistance,
} from '../src/core/taste.ts';
import { RecipeV1Schema, STARTER_RECIPES, type CameraId, type RecipeV1 } from '../src/core/recipeV1.ts';
import { RecipeEditor } from '../frontend/src/components/RecipeEditor.tsx';
import { createDomHarness, type MountedHarness } from './domHarness.ts';

let harness: MountedHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.unmount();
    harness = null;
  }
});

function buildRecipe(overrides: {
  readonly id: string;
  readonly name: string;
  readonly camera: CameraId;
  readonly effect: string;
  readonly wbMode?: string;
  readonly kelvin?: number | null;
  readonly wbA?: number;
  readonly wbG?: number;
  readonly saturation?: number;
  readonly contrast?: number;
  readonly contrastHighlight?: number;
  readonly contrastShadow?: number;
  readonly clarity?: number;
  readonly highLowKey?: number;
  readonly exposureBias?: number;
  readonly grain?: RecipeV1['look']['grain'];
}): RecipeV1 {
  return RecipeV1Schema.parse({
    schemaVersion: 1,
    id: overrides.id,
    name: overrides.name,
    camera: overrides.camera,
    notes: '',
    tags: [],
    look: {
      effect: overrides.effect,
      saturation: overrides.saturation ?? 0,
      hue: 0,
      highLowKey: overrides.highLowKey ?? 0,
      contrast: overrides.contrast ?? 0,
      contrastHighlight: overrides.contrastHighlight ?? 0,
      contrastShadow: overrides.contrastShadow ?? 0,
      sharpness: 0,
      shading: 0,
      clarity: overrides.clarity ?? 0,
      exposureBias: overrides.exposureBias ?? 0,
      grain: overrides.grain ?? 'Off',
      toning: 'Off',
      filterEffect: 'Off',
      chromeEffect: 'Off',
      chromeBlue: 'Off',
      dynamicRange: 'Off',
    },
    wb: {
      mode: overrides.wbMode ?? 'Daylight',
      kelvin: overrides.kelvin ?? null,
      shift: {
        a: overrides.wbA ?? 0,
        g: overrides.wbG ?? 0,
      },
    },
  });
}

describe('9-Axis Taste Space, Numeric Diff & Find Similar (taste.ts)', () => {
  it('extracts 9-axis taste features across all 4 supported cameras', () => {
    const gr4 = buildRecipe({
      id: 'gr4-warm',
      name: 'GR4 Warm Punchy',
      camera: 'ricoh-gr4',
      effect: 'Positive Film',
      wbMode: 'Shade',
      wbA: 5,
      wbG: 2,
      saturation: 2,
      contrast: 3,
      contrastHighlight: -2,
      contrastShadow: 2,
      clarity: 2,
      highLowKey: 1,
      exposureBias: 0.6,
      grain: 'Strong',
    });

    const gr3 = buildRecipe({
      id: 'gr3-cool',
      name: 'GR3 Cool Soft',
      camera: 'ricoh-gr3',
      effect: 'Negative Film',
      wbMode: 'Color Temp',
      kelvin: 4200,
      wbA: -4,
      wbG: -3,
      saturation: -2,
      contrast: -2,
      clarity: -2,
      highLowKey: -2,
    });

    const x100v = buildRecipe({
      id: 'x100v-chrome',
      name: 'X100V Classic Chrome',
      camera: 'fuji-x100v',
      effect: 'Classic Chrome',
      wbMode: 'Kelvin',
      kelvin: 6500,
      wbA: 4,  // R +4
      wbG: -4, // B -4 => warm!
      saturation: -1,
      contrastHighlight: -1,
      contrastShadow: 2,
      clarity: -2,
      exposureBias: 0.3,
      grain: 'Weak Large',
    });

    const fujiX = buildRecipe({
      id: 'fujix-velvia',
      name: 'Fuji X Velvia',
      camera: 'fuji-x',
      effect: 'Velvia/Vivid',
      wbMode: 'Auto Ambience Priority',
      wbA: -3, // R -3
      wbG: 3,  // B +3 => cool!
      saturation: 3,
      contrastHighlight: 2,
      contrastShadow: 2,
      clarity: 3,
      grain: 'Strong Large',
    });

    for (const recipe of [gr4, gr3, x100v, fujiX]) {
      const vec = extractTasteFeatures(recipe);
      for (const axis of TASTE_AXES) {
        expect(Number.isFinite(vec[axis])).toBe(true);
      }
    }

    const fGr4 = extractTasteFeatures(gr4);
    const fGr3 = extractTasteFeatures(gr3);
    const fX100v = extractTasteFeatures(x100v);
    const fFujiX = extractTasteFeatures(fujiX);

    expect(fGr4.warmth).toBeGreaterThan(0.5);
    expect(fGr4.contrast).toBeGreaterThan(0.7);
    expect(fGr4.grain).toBe(1);
    expect(fGr4.key).toBeGreaterThan(0.3);

    expect(fGr3.warmth).toBeLessThan(-0.3);
    expect(fGr3.tint).toBeLessThan(-0.1);
    expect(fGr3.contrast).toBeLessThan(-0.4);
    expect(fGr3.grain).toBe(0);

    // Fuji R+4, B-4 + 6500K is strongly warm and near-neutral tint
    expect(fX100v.warmth).toBeGreaterThan(0.5);
    expect(Math.abs(fX100v.tint)).toBeLessThan(0.05);
    expect(fX100v.saturation).toBeLessThan(-0.3);
    expect(fX100v.grain).toBeCloseTo(0.55, 2);

    // Fuji Velvia + Color +3 is strongly saturated and grainy
    expect(fFujiX.saturation).toBeGreaterThan(0.9);
    expect(fFujiX.grain).toBe(1);
  });

  it('detects monochrome recipes and builds readable taste descriptions', () => {
    const grMono = buildRecipe({
      id: 'mono-gr4',
      name: 'Street B&W',
      camera: 'ricoh-gr4',
      effect: 'Hi-Contrast B&W',
      contrast: 2,
      grain: 'Strong',
    });
    const fujiAcros = buildRecipe({
      id: 'acros-fuji',
      name: 'ACROS Film',
      camera: 'fuji-x100v',
      effect: 'ACROS',
      contrastShadow: 2,
    });
    const neutral = buildRecipe({
      id: 'neutral-std',
      name: 'Neutral Standard',
      camera: 'ricoh-gr4',
      effect: 'Standard',
    });

    expect(isMonoRecipe(grMono)).toBe(true);
    expect(isMonoRecipe(fujiAcros)).toBe(true);
    expect(isMonoRecipe(neutral)).toBe(false);
    expect(isMonoRecipe(STARTER_RECIPES[0])).toBe(false);

    expect(describeTaste(grMono)).toContain('monochrome');
    expect(describeTaste(grMono)).toContain('grainy');
    expect(describeTaste(neutral)).toBe('neutral');
  });

  it('satisfies distance symmetry, mono penalty, and ranks nearest vs opposite recipes accurately', () => {
    const warmPunchy = buildRecipe({
      id: 'warm-punchy',
      name: 'Warm Punchy',
      camera: 'ricoh-gr4',
      effect: 'Positive Film',
      wbMode: 'Shade',
      wbA: 6,
      saturation: 2,
      contrast: 3,
      clarity: 2,
      grain: 'Strong',
    });
    const warmSimilar = buildRecipe({
      id: 'warm-similar',
      name: 'Warm Similar',
      camera: 'ricoh-gr4',
      effect: 'Positive Film',
      wbMode: 'Shade',
      wbA: 5,
      saturation: 2,
      contrast: 2,
      clarity: 2,
      grain: 'Medium',
    });
    const coolFlat = buildRecipe({
      id: 'cool-flat',
      name: 'Cool Flat',
      camera: 'ricoh-gr4',
      effect: 'Negative Film',
      wbMode: 'Color Temp',
      kelvin: 4000,
      wbA: -6,
      saturation: -2,
      contrast: -3,
      clarity: -2,
      grain: 'Off',
    });
    const monoLook = buildRecipe({
      id: 'mono-look',
      name: 'Mono Look',
      camera: 'ricoh-gr4',
      effect: 'Monotone',
    });

    // Zero self-distance and exact symmetry
    expect(tasteDistance(warmPunchy, warmPunchy)).toBe(0);
    expect(tasteDistance(warmPunchy, coolFlat)).toBeCloseTo(tasteDistance(coolFlat, warmPunchy), 10);
    expect(tasteDistance(warmPunchy, coolFlat, { opposite: true })).toBeCloseTo(
      tasteDistance(coolFlat, warmPunchy, { opposite: true }),
      10,
    );

    // Mono mismatch penalty >= 2
    expect(tasteDistance(warmPunchy, monoLook)).toBeGreaterThanOrEqual(2);

    // Nearest ranking puts warmSimilar first
    const pool = [warmPunchy, warmSimilar, coolFlat, monoLook];
    const nearest = findNearestRecipes(warmPunchy, pool, { limit: 3 });
    expect(nearest).toHaveLength(3);
    expect(nearest[0].recipe.id).toBe('warm-similar');

    // Opposite ranking puts coolFlat first
    const opposite = findNearestRecipes(warmPunchy, pool, { opposite: true, limit: 3 });
    expect(opposite[0].recipe.id).toBe('cool-flat');
  });

  it('produces structured field-by-field diffs with numeric deltas and plain-English explanations', () => {
    const oldRecipe = STARTER_RECIPES[0];
    const newRecipe = RecipeV1Schema.parse({
      ...oldRecipe,
      look: {
        ...oldRecipe.look,
        effect: 'Negative Film',
        contrast: -1,
        clarity: 2,
        exposureBias: 0.6,
        grain: 'Medium',
      },
      wb: {
        mode: 'Color Temp',
        kelvin: 6200,
        shift: { a: 5, g: -1 },
      },
    });

    const diffs = diffRecipes(oldRecipe, newRecipe);
    const byField = new Map(diffs.map((d) => [d.field, d]));

    expect(byField.has('look.effect')).toBe(true);
    expect(byField.get('look.effect')?.before).toBe('Positive Film');
    expect(byField.get('look.effect')?.after).toBe('Negative Film');
    expect(byField.get('look.effect')?.explanation).toContain('tone curve');

    expect(byField.get('look.contrast')?.delta).toBe(-2);
    expect(byField.get('look.clarity')?.delta).toBe(2);
    expect(byField.get('look.exposureBias')?.delta).toBe(0.6);
    expect(byField.get('look.grain')?.after).toBe('Medium');
    expect(byField.get('wb.mode')?.after).toBe('Color Temp');
    expect(byField.get('wb.kelvin')?.afterDisplay).toBe('6200K');
    expect(byField.get('wb.shift.a')?.delta).toBe(3);

    // Unchanged fields are omitted
    expect(byField.has('wb.shift.g')).toBe(false);
    expect(diffRecipes(oldRecipe, oldRecipe)).toEqual([]);
  });

  it('renders taste descriptor badge, Most Similar/Opposite search, and field-by-field diff table in RecipeEditor', async () => {
    const active = STARTER_RECIPES[0];
    const loaded: RecipeV1[] = [];

    harness = createDomHarness();
    await harness.render(
      React.createElement(RecipeEditor, {
        recipe: active,
        libraryRecipes: STARTER_RECIPES,
        signedIn: true,
        canShare: false,
        saved: null,
        onRevoke: async () => {},
        saving: false,
        onChange: (next) => loaded.push(next),
        onSave: () => {},
        onSaveTranslated: () => {},
        onDuplicate: () => {},
        onShare: async () => {},
        onNotify: () => {},
      }),
    );

    const text = harness.container.textContent;
    expect(text).toContain(describeTaste(active));
    expect(text).toContain('Compare & Find Similar');
    expect(text).toContain('Soft Street Negative');
    expect(text).toContain('Neutral Chrome Everyday');

    // Toggle Most Opposite and click Diff on top match
    await harness.clickButton('Most Opposite');
    await harness.clickButton('Diff');
    expect(harness.container.textContent).toContain('Base Profile');
    expect(harness.container.textContent).toContain('→');
  });
});
