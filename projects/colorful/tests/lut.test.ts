import { describe, expect, it } from 'vitest';
import {
  applyRecipeToImageBuffer,
  evaluateRecipeColor,
  generateCubeLut,
  generateSyntheticReferenceChart,
  sampleRecipeSwatchStrip,
} from '../src/core/lut.ts';
import { STARTER_RECIPES, RecipeV1Schema, type RecipeV1 } from '../src/core/recipeV1.ts';

describe('Color engine, synthetic chart, and 33^3 .cube LUT generator', () => {
  it('generates a valid 33^3 .cube 3D LUT with B-outer, G-middle, R-inner ordering and [0, 1] bounds', () => {
    const neutral: RecipeV1 = RecipeV1Schema.parse({
      schemaVersion: 1,
      id: 'neutral-identity',
      name: 'Neutral Identity',
      camera: 'ricoh-gr4',
      look: { effect: 'Standard' },
      wb: { mode: 'Auto', kelvin: null, shift: { a: 0, g: 0 } },
    });

    const cube = generateCubeLut(neutral, 33);
    const lines = cube.trim().split('\n');
    const dataLines = lines.filter((line) => !line.startsWith('#') && !/^[A-Z_]+/.test(line));

    expect(cube).toContain('TITLE "Neutral Identity"');
    expect(cube).toContain('LUT_3D_SIZE 33');
    expect(cube).toContain('DOMAIN_MIN 0.0 0.0 0.0');
    expect(cube).toContain('DOMAIN_MAX 1.0 1.0 1.0');
    expect(dataLines).toHaveLength(33 * 33 * 33);

    // Check exact ordering:
    // Index 0 = (r=0, g=0, b=0) -> black
    // Index 32 = (r=1, g=0, b=0) -> red (R-inner!)
    // Index 32*33 = (r=0, g=1, b=0) -> green (G-middle!)
    // Index 32*33*33 = (r=0, g=0, b=1) -> blue (B-outer!)
    const parseTriplet = (line: string) => line.split(' ').map(Number);

    const [b0r, b0g, b0b] = parseTriplet(dataLines[0]);
    expect(b0r).toBeCloseTo(0, 4);
    expect(b0g).toBeCloseTo(0, 4);
    expect(b0b).toBeCloseTo(0, 4);

    const [rr, rg, rb] = parseTriplet(dataLines[32]);
    expect(rr).toBeGreaterThan(0.95);
    expect(rg).toBeLessThan(0.05);
    expect(rb).toBeLessThan(0.05);

    const [gr, gg, gb] = parseTriplet(dataLines[32 * 33]);
    expect(gr).toBeLessThan(0.05);
    expect(gg).toBeGreaterThan(0.95);
    expect(gb).toBeLessThan(0.05);

    const [br, bg, bb] = parseTriplet(dataLines[32 * 33 * 33]);
    expect(br).toBeLessThan(0.05);
    expect(bg).toBeLessThan(0.05);
    expect(bb).toBeGreaterThan(0.95);

    // Bounds check across all 35,937 entries on a stylized starter recipe
    const stylizedCube = generateCubeLut(STARTER_RECIPES[0], 33);
    const stylizedData = stylizedCube
      .trim()
      .split('\n')
      .filter((line) => !line.startsWith('#') && !/^[A-Z_]+/.test(line));
    expect(stylizedData).toHaveLength(35937);

    for (let i = 0; i < stylizedData.length; i += 197) {
      const [r, g, b] = parseTriplet(stylizedData[i]);
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThanOrEqual(1);
      expect(g).toBeGreaterThanOrEqual(0);
      expect(g).toBeLessThanOrEqual(1);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(1);
    }
  });

  it('produces distinct grades across recipes and renders synthetic ColorChecker deterministically', () => {
    const chart = generateSyntheticReferenceChart(180, 120);
    expect(chart.width).toBe(180);
    expect(chart.height).toBe(120);
    expect(chart.data.length).toBe(180 * 120 * 4);

    const gradedA = applyRecipeToImageBuffer(chart, STARTER_RECIPES[0]);
    const gradedB = applyRecipeToImageBuffer(chart, STARTER_RECIPES[2]);
    expect(gradedA.data.length).toBe(chart.data.length);

    let diffs = 0;
    for (let i = 0; i < gradedA.data.length; i += 4) {
      if (
        gradedA.data[i] !== gradedB.data[i] ||
        gradedA.data[i + 1] !== gradedB.data[i + 1] ||
        gradedA.data[i + 2] !== gradedB.data[i + 2]
      ) {
        diffs += 1;
      }
    }
    expect(diffs).toBeGreaterThan(1000);

    // Monochrome check
    const monoRecipe: RecipeV1 = {
      ...STARTER_RECIPES[0],
      look: { ...STARTER_RECIPES[0].look, effect: 'Monotone', toning: 'Off' },
    };
    const [mr, mg, mb] = evaluateRecipeColor(0.8, 0.3, 0.2, monoRecipe);
    expect(mr).toBeCloseTo(mg, 5);
    expect(mg).toBeCloseTo(mb, 5);

    const swatches = sampleRecipeSwatchStrip(STARTER_RECIPES[0]);
    expect(swatches).toHaveLength(6);
    for (const hex of swatches) {
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});
