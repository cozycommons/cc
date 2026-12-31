import { CAMERAS, type RecipeV1 } from './recipeV1.ts';

export const TASTE_AXES = [
  'warmth',
  'tint',
  'saturation',
  'contrast',
  'highlights',
  'shadows',
  'clarity',
  'key',
  'grain',
] as const;

export type TasteAxis = (typeof TASTE_AXES)[number];
export type TasteVector = Readonly<Record<TasteAxis, number>>;

const AXIS_WORDS: Readonly<Record<TasteAxis, readonly [string, string]>> = {
  warmth: ['cool', 'warm'],
  tint: ['green', 'magenta'],
  saturation: ['muted', 'saturated'],
  contrast: ['flat', 'punchy'],
  highlights: ['soft highlights', 'hard highlights'],
  shadows: ['lifted shadows', 'deep shadows'],
  clarity: ['soft', 'crisp'],
  key: ['dark', 'bright'],
  grain: ['', 'grainy'],
};

const DAYLIGHT_MIRED = 1e6 / 5500;
const WARM_MODE_KELVIN: Readonly<Record<string, number>> = {
  Cloudy: 6500,
  Shade: 7500,
};
const MIRED_PER_STEP = 5;
const FUJI_SHIFT_NORM = Math.SQRT2 * 9;

const MONO_BASE_LOOKS = new Set([
  'Monotone',
  'Soft Monotone',
  'Hard Monotone',
  'Hi-Contrast B&W',
  'ACROS',
  'Acros',
  'Monochrome',
  'Sepia',
]);

// Subtle base-profile perceptual priors across Ricoh Image Control & Fujifilm Film Simulations
const BASE_LOOK_PRIORS: Readonly<Record<string, Partial<Record<TasteAxis, number>>>> = {
  'Positive Film': { saturation: 0.12, contrast: 0.15 },
  'Negative Film': { saturation: -0.1, contrast: -0.1, shadows: -0.1 },
  Vivid: { saturation: 0.28, contrast: 0.12 },
  'Velvia/Vivid': { saturation: 0.3, contrast: 0.15 },
  'Classic Chrome': { saturation: -0.22, contrast: 0.12, shadows: 0.1 },
  'Classic Neg.': { saturation: -0.08, contrast: 0.18, warmth: 0.08 },
  'Nostalgic Neg.': { warmth: 0.22, saturation: -0.05, shadows: -0.08 },
  'ETERNA/Cinema': { saturation: -0.22, contrast: -0.2, shadows: -0.15 },
  'ETERNA Bleach Bypass': { saturation: -0.45, contrast: 0.35 },
  'Bleach Bypass': { saturation: -0.45, contrast: 0.35 },
  'ASTIA/Soft': { saturation: 0.05, contrast: -0.1, highlights: -0.1 },
  'PRO Neg. Std': { saturation: -0.12, contrast: -0.15 },
  'PRO Neg. Hi': { saturation: -0.08, contrast: 0.12 },
  'REALA ACE': { contrast: 0.06 },
  Retro: { saturation: -0.2, warmth: 0.15, shadows: -0.15 },
  'Cinema (Yellow)': { warmth: 0.2, saturation: -0.1, contrast: 0.08 },
  'Cinema (Green)': { tint: -0.18, saturation: -0.1, contrast: 0.08 },
  'Cross Processing': { saturation: 0.15, contrast: 0.16 },
  'HDR Tone': { clarity: 0.25, contrast: 0.1 },
  'Soft Monotone': { contrast: -0.15 },
  'Hard Monotone': { contrast: 0.25 },
  'Hi-Contrast B&W': { contrast: 0.45, clarity: 0.15 },
  ACROS: { contrast: 0.18, grain: 0.1 },
  Sepia: { warmth: 0.2 },
};

const GRAIN_SCORES: Readonly<Record<string, number>> = {
  Off: 0,
  Weak: 1 / 3,
  Medium: 2 / 3,
  Strong: 1,
  'Weak Small': 0.45,
  'Weak Large': 0.55,
  'Strong Small': 0.85,
  'Strong Large': 1,
};

export function isMonoRecipe(recipe: RecipeV1): boolean {
  const base = recipe.look.effect.split('+')[0]?.trim() ?? '';
  return MONO_BASE_LOOKS.has(base);
}

/**
 * Project any RecipeV1 across all 4 supported cameras (`ricoh-gr4`, `ricoh-gr3`,
 * `fuji-x100v`, `fuji-x`) onto the 9-axis perceptual taste space.
 */
export function extractTasteFeatures(recipe: RecipeV1): TasteVector {
  const cam = CAMERAS[recipe.camera];
  const prior = BASE_LOOK_PRIORS[recipe.look.effect] ?? {};
  const mono = isMonoRecipe(recipe);

  const kelvin = recipe.wb.kelvin ?? WARM_MODE_KELVIN[recipe.wb.mode] ?? null;
  let mired = kelvin ? DAYLIGHT_MIRED - 1e6 / kelvin : 0;
  if (
    recipe.wb.mode === 'Auto Warmth Priority' ||
    recipe.wb.mode === 'Auto Ambience Priority'
  ) {
    mired += 2 * MIRED_PER_STEP;
  }

  const grain = Math.min(1, (GRAIN_SCORES[recipe.look.grain] ?? 0) + (prior.grain ?? 0));

  if (cam.brand === 'fujifilm') {
    const r = recipe.wb.shift.a;
    const b = recipe.wb.shift.g;
    const highlight = recipe.look.contrastHighlight;
    const shadow = recipe.look.contrastShadow;
    return {
      warmth: mired / (MIRED_PER_STEP * 14) + (r - b) / FUJI_SHIFT_NORM + (prior.warmth ?? 0),
      tint: (r + b) / FUJI_SHIFT_NORM + (prior.tint ?? 0),
      saturation: mono ? 0 : recipe.look.saturation / 4 + (prior.saturation ?? 0),
      contrast: (highlight + shadow) / 8 + recipe.look.contrast / 4 + (prior.contrast ?? 0),
      highlights: highlight / 4 + (prior.highlights ?? 0),
      shadows: shadow / 4 + (prior.shadows ?? 0),
      clarity: recipe.look.clarity / 5 + (prior.clarity ?? 0),
      key: recipe.look.exposureBias / 3 + (prior.key ?? 0),
      grain,
    };
  }

  return {
    warmth: (mired / MIRED_PER_STEP + recipe.wb.shift.a) / 14 + (prior.warmth ?? 0),
    tint: recipe.wb.shift.g / 14 + (prior.tint ?? 0),
    saturation: mono ? 0 : recipe.look.saturation / 4 + (prior.saturation ?? 0),
    contrast: recipe.look.contrast / 4 + (prior.contrast ?? 0),
    highlights: recipe.look.contrastHighlight / 4 + (prior.highlights ?? 0),
    shadows: recipe.look.contrastShadow / 4 + (prior.shadows ?? 0),
    clarity: recipe.look.clarity / 4 + (prior.clarity ?? 0),
    key: recipe.look.highLowKey / 4 + recipe.look.exposureBias / 6 + (prior.key ?? 0),
    grain,
  };
}

/**
 * Concise human-readable descriptor of a recipe's visual signature,
 * e.g. `"warm · punchy · grainy"` or `"monochrome · punchy"`.
 */
export function describeTaste(recipe: RecipeV1): string {
  const vec = extractTasteFeatures(recipe);
  const mono = isMonoRecipe(recipe);

  const leaning = TASTE_AXES.filter((axis) => {
    if (mono && axis === 'saturation') return false;
    const val = vec[axis];
    const word = val >= 0 ? AXIS_WORDS[axis][1] : AXIS_WORDS[axis][0];
    return Math.abs(val) >= 0.25 && word.length > 0;
  }).sort((a, b) => Math.abs(vec[b]) - Math.abs(vec[a]));

  const words = leaning.slice(0, 4).map((axis) => (vec[axis] >= 0 ? AXIS_WORDS[axis][1] : AXIS_WORDS[axis][0]));
  if (mono) {
    const combined = ['monochrome', ...words.slice(0, 3)];
    return combined.join(' · ');
  }
  return words.length > 0 ? words.join(' · ') : 'neutral';
}

export interface TasteDistanceOptions {
  readonly opposite?: boolean;
}

/**
 * Euclidean distance in the 9-axis taste space, with mono/base-profile penalties
 * matching `taste.py`. With `opposite: true`, measures distance from the mirror image.
 */
export function tasteDistance(
  a: RecipeV1,
  b: RecipeV1,
  options: TasteDistanceOptions = {},
): number {
  const opposite = options.opposite ?? false;
  const fa = extractTasteFeatures(a);
  const fb = extractTasteFeatures(b);
  const sign = opposite ? -1 : 1;

  let sumSq = 0;
  for (const axis of TASTE_AXES) {
    const d = sign * fa[axis] - fb[axis];
    sumSq += d * d;
  }

  let spread = Math.sqrt(sumSq);
  if (isMonoRecipe(a) !== isMonoRecipe(b)) {
    spread += 2;
  } else if (!opposite && a.look.effect !== b.look.effect) {
    spread += 0.5;
  }
  return spread;
}

export interface NearestRecipeMatch {
  readonly recipe: RecipeV1;
  readonly distance: number;
  readonly description: string;
}

export interface FindNearestOptions {
  readonly opposite?: boolean;
  readonly limit?: number;
  readonly sameCameraOnly?: boolean;
}

export function findNearestRecipes(
  target: RecipeV1,
  pool: readonly RecipeV1[],
  options: FindNearestOptions = {},
): readonly NearestRecipeMatch[] {
  const opposite = options.opposite ?? false;
  const sameCameraOnly = options.sameCameraOnly ?? false;
  const limit = options.limit;

  const candidates = pool.filter((candidate) => {
    if (candidate.id === target.id) return false;
    if (sameCameraOnly && candidate.camera !== target.camera) return false;
    return true;
  });

  const ranked = candidates
    .map((recipe) => ({
      recipe,
      distance: Math.round(tasteDistance(target, recipe, { opposite }) * 1000) / 1000,
      description: describeTaste(recipe),
    }))
    .sort((a, b) => a.distance - b.distance || a.recipe.id.localeCompare(b.recipe.id));

  return typeof limit === 'number' && limit >= 0 ? ranked.slice(0, limit) : ranked;
}

export interface RecipeDiffItem {
  readonly field: string;
  readonly label: string;
  readonly before: string | number | null;
  readonly after: string | number | null;
  readonly beforeDisplay: string;
  readonly afterDisplay: string;
  readonly delta: number | null;
  readonly explanation: string;
}

const FIELD_EXPLANATIONS: Readonly<Record<string, string>> = {
  camera: 'changes the target camera sensor, color science, and available parameters',
  'look.effect': 'the base tone curve and color mapping; every other setting adjusts it',
  'wb.mode': 'which light source the camera treats as neutral',
  'wb.kelvin': 'the color temperature treated as neutral; a higher Kelvin warms the picture',
  'wb.shift.a': 'amber/blue (or red/cyan) shift; positive warms skin and shifts skies toward cyan',
  'wb.shift.g': 'magenta/green (or blue/yellow) shift; shifts skin flush vs green/yellow cast',
  'look.saturation': 'color intensity; positive values enrich hues, negative values mute them',
  'look.hue': 'rotates every color together, moving skin and sky simultaneously',
  'look.highLowKey': 'midtone brightness without changing camera exposure',
  'look.contrast': 'slope of the overall tone curve',
  'look.contrastHighlight': 'how hard bright areas roll off; lower protects skies and lit faces',
  'look.contrastShadow': 'how deep dark areas go; lower lifts shadows for a softer, faded look',
  'look.sharpness': 'edge contrast; higher values accentuate skin and surface texture',
  'look.shading': 'darkens or brightens the frame corners (vignette)',
  'look.clarity': 'local micro-contrast; higher adds grit, lower softens faces',
  'look.exposureBias': 'camera exposure compensation in EV stops',
  'look.grain': 'adds simulated film-like grain texture',
  'look.toning': 'tints monochrome highlights and midtones',
  'look.filterEffect': 'color filter response before monochrome conversion',
  'look.chromeEffect': 'deepens and adds tonal gradation to strongly saturated colors',
  'look.chromeBlue': 'deepens blue skies and saturated blue tones',
  'look.dynamicRange': 'extends highlight headroom by underexposing and lifting midtones',
};

function formatDiffValue(value: string | number | null, field: string): string {
  if (value === null) return 'unset';
  if (typeof value === 'number') {
    if (field === 'wb.kelvin') return `${value}K`;
    if (field === 'look.exposureBias') return `${value > 0 ? '+' : ''}${value.toFixed(1)} EV`;
    return value > 0 ? `+${value}` : `${value}`;
  }
  return value;
}

/**
 * Structured field-by-field diff between two RecipeV1 objects with numeric deltas
 * and plain-English explanations of what each change does to the picture.
 */
export function diffRecipes(oldRecipe: RecipeV1, newRecipe: RecipeV1): readonly RecipeDiffItem[] {
  const newCam = CAMERAS[newRecipe.camera];
  const shiftALabel = `WB Shift (${newCam.wbShiftLabels.aNegative}/${newCam.wbShiftLabels.aPositive})`;
  const shiftGLabel = `WB Shift (${newCam.wbShiftLabels.gNegative}/${newCam.wbShiftLabels.gPositive})`;

  const specs: readonly (readonly [string, string, string | number | null, string | number | null])[] = [
    ['camera', 'Camera', CAMERAS[oldRecipe.camera].label, CAMERAS[newRecipe.camera].label],
    ['look.effect', 'Base Profile', oldRecipe.look.effect, newRecipe.look.effect],
    ['wb.mode', 'WB Mode', oldRecipe.wb.mode, newRecipe.wb.mode],
    ['wb.kelvin', 'WB Kelvin', oldRecipe.wb.kelvin, newRecipe.wb.kelvin],
    ['wb.shift.a', shiftALabel, oldRecipe.wb.shift.a, newRecipe.wb.shift.a],
    ['wb.shift.g', shiftGLabel, oldRecipe.wb.shift.g, newRecipe.wb.shift.g],
    ['look.saturation', newCam.brand === 'ricoh' ? 'Saturation' : 'Color', oldRecipe.look.saturation, newRecipe.look.saturation],
    ['look.hue', 'Hue', oldRecipe.look.hue, newRecipe.look.hue],
    ['look.highLowKey', 'High / Low Key', oldRecipe.look.highLowKey, newRecipe.look.highLowKey],
    ['look.contrast', 'Contrast', oldRecipe.look.contrast, newRecipe.look.contrast],
    ['look.contrastHighlight', 'Highlights', oldRecipe.look.contrastHighlight, newRecipe.look.contrastHighlight],
    ['look.contrastShadow', 'Shadows', oldRecipe.look.contrastShadow, newRecipe.look.contrastShadow],
    ['look.sharpness', 'Sharpness', oldRecipe.look.sharpness, newRecipe.look.sharpness],
    ['look.shading', 'Shading', oldRecipe.look.shading, newRecipe.look.shading],
    ['look.clarity', 'Clarity', oldRecipe.look.clarity, newRecipe.look.clarity],
    ['look.exposureBias', 'Exposure Bias', oldRecipe.look.exposureBias, newRecipe.look.exposureBias],
    ['look.grain', 'Grain', oldRecipe.look.grain, newRecipe.look.grain],
    ['look.toning', 'Toning', oldRecipe.look.toning, newRecipe.look.toning],
    ['look.filterEffect', 'Filter Effect', oldRecipe.look.filterEffect, newRecipe.look.filterEffect],
    ['look.chromeEffect', 'Color Chrome', oldRecipe.look.chromeEffect, newRecipe.look.chromeEffect],
    ['look.chromeBlue', 'Color Chrome Blue', oldRecipe.look.chromeBlue, newRecipe.look.chromeBlue],
    ['look.dynamicRange', 'Dynamic Range', oldRecipe.look.dynamicRange, newRecipe.look.dynamicRange],
  ];

  const items: RecipeDiffItem[] = [];
  for (const [field, label, before, after] of specs) {
    if (before === after) continue;
    const delta =
      typeof before === 'number' && typeof after === 'number'
        ? Math.round((after - before) * 100) / 100
        : null;
    items.push({
      field,
      label,
      before,
      after,
      beforeDisplay: formatDiffValue(before, field),
      afterDisplay: formatDiffValue(after, field),
      delta,
      explanation: FIELD_EXPLANATIONS[field] ?? '',
    });
  }

  return items;
}
