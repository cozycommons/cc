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

// Exact axis labels matching colorful/src/colorful/taste.py (3b8b82ff)
const AXIS_WORDS: Readonly<Record<TasteAxis, readonly [string, string]>> = {
  warmth: ['cool', 'warm'],
  tint: ['green', 'magenta'],
  saturation: ['muted', 'saturated'],
  contrast: ['flat', 'contrasty'],
  highlights: ['soft highlights', 'hard highlights'],
  shadows: ['lifted shadows', 'deep shadows'],
  clarity: ['soft', 'crisp'],
  key: ['dark', 'bright'],
  grain: ['', 'grainy'],
};

const DAYLIGHT_MIRED = 1e6 / 5500;
// Presets that render warmer than Daylight in the same light.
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

function safeNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function fujiGrainScore(grain: unknown): number {
  if (typeof grain !== 'string') return 0;
  if (grain === 'Off') return 0;
  if (grain.startsWith('Weak')) return 0.5;
  if (grain.startsWith('Strong')) return 1;
  return 0;
}

function ricohGrainScore(grain: unknown): number {
  if (typeof grain !== 'string') return 0;
  if (grain === 'Off') return 0;
  if (grain === 'Medium') return 2 / 3;
  if (grain.startsWith('Weak') || grain === '1') return 1 / 3;
  if (grain === '2') return 2 / 3;
  if (grain.startsWith('Strong') || grain === '3') return 1;
  return 0;
}

export function isMonoRecipe(recipe: RecipeV1): boolean {
  const raw = typeof recipe.look?.effect === 'string' ? recipe.look.effect : '';
  const base = raw.split('+')[0]?.trim() ?? '';
  return MONO_BASE_LOOKS.has(base);
}

/**
 * Project any RecipeV1 across all 4 supported cameras (`ricoh-gr4`, `ricoh-gr3`,
 * `fuji-x100v`, `fuji-x`) onto the 9-axis perceptual taste space with exact
 * numerical parity to `colorful/src/colorful/taste.py`.
 */
export function extractTasteFeatures(recipe: RecipeV1): TasteVector {
  const cam = CAMERAS[recipe.camera];
  const wbMode = typeof recipe.wb?.mode === 'string' ? recipe.wb.mode : 'Auto';
  const rawKelvin =
    typeof recipe.wb?.kelvin === 'number' && Number.isFinite(recipe.wb.kelvin) && recipe.wb.kelvin > 0
      ? recipe.wb.kelvin
      : null;
  const kelvin = rawKelvin ?? WARM_MODE_KELVIN[wbMode] ?? null;

  let mired = kelvin ? DAYLIGHT_MIRED - 1e6 / kelvin : 0;
  if (wbMode === 'Auto Warmth Priority' || wbMode === 'Auto Ambience Priority') {
    mired += 2 * MIRED_PER_STEP;
  }

  if (cam?.brand === 'fujifilm') {
    const r = safeNum(recipe.wb?.shift?.a);
    const b = safeNum(recipe.wb?.shift?.g);
    const highlight = safeNum(recipe.look?.contrastHighlight);
    const shadow = safeNum(recipe.look?.contrastShadow);
    return {
      warmth: mired / (MIRED_PER_STEP * 14) + (r - b) / FUJI_SHIFT_NORM,
      tint: (r + b) / FUJI_SHIFT_NORM,
      saturation: safeNum(recipe.look?.saturation) / 4,
      contrast: (highlight + shadow) / 8,
      highlights: highlight / 4,
      shadows: shadow / 4,
      clarity: safeNum(recipe.look?.clarity) / 5,
      key: 0,
      grain: fujiGrainScore(recipe.look?.grain),
    };
  }

  return {
    warmth: (mired / MIRED_PER_STEP + safeNum(recipe.wb?.shift?.a)) / 14,
    tint: safeNum(recipe.wb?.shift?.g) / 14,
    saturation: safeNum(recipe.look?.saturation) / 4,
    contrast: safeNum(recipe.look?.contrast) / 4,
    highlights: safeNum(recipe.look?.contrastHighlight) / 4,
    shadows: safeNum(recipe.look?.contrastShadow) / 4,
    clarity: safeNum(recipe.look?.clarity) / 4,
    key: safeNum(recipe.look?.highLowKey) / 4,
    grain: ricohGrainScore(recipe.look?.grain),
  };
}

/**
 * Concise human-readable descriptor of a recipe's visual signature,
 * e.g. `"warm · contrasty · grainy"` or `"monochrome · contrasty"`.
 */
export function describeTaste(recipe: RecipeV1): string {
  const vec = extractTasteFeatures(recipe);
  const mono = isMonoRecipe(recipe);

  const leaning = TASTE_AXES.filter((axis) => {
    if (mono && axis === 'saturation') return false;
    const val = vec[axis];
    const word = val > 0 ? AXIS_WORDS[axis][1] : AXIS_WORDS[axis][0];
    return Math.abs(val) >= 0.25 && word.length > 0;
  }).sort((a, b) => Math.abs(vec[b]) - Math.abs(vec[a]));

  const words = leaning.slice(0, 4).map((axis) => (vec[axis] > 0 ? AXIS_WORDS[axis][1] : AXIS_WORDS[axis][0]));
  if (mono) {
    return ['monochrome', ...words.slice(0, 3)].join(' · ');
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
  } else if (!opposite && a.look?.effect !== b.look?.effect) {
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
      rawDistance: tasteDistance(target, recipe, { opposite }),
      description: describeTaste(recipe),
    }))
    .sort((a, b) => a.rawDistance - b.rawDistance || a.recipe.id.localeCompare(b.recipe.id))
    .map(({ recipe, rawDistance, description }) => ({
      recipe,
      distance: Math.round(rawDistance * 1000) / 1000,
      description,
    }));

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

// Plain-English explanations ported directly from taste.py EFFECTS
const FIELD_EXPLANATIONS: Readonly<Record<string, string>> = {
  camera: 'changes the target camera sensor, color science, and available parameters',
  'look.effect': 'the base tone curve and colour mapping; every other setting adjusts it',
  'wb.mode': 'which light the camera treats as neutral',
  'wb.kelvin': 'the colour temperature treated as neutral; a higher number makes the picture warmer',
  'wb.shift.a': 'amber/blue (or red/cyan) shift; amber warms skin toward orange and turns blue sky toward cyan',
  'wb.shift.g': 'magenta/green (or blue/yellow) shift; magenta flushes skin, green makes it sallow',
  'look.saturation': 'colour intensity; it strengthens any colour cast as well, skin included',
  'look.hue': 'rotates every colour together, so skin and sky both move',
  'look.highLowKey': 'midtone brightness without changing exposure',
  'look.contrast': 'slope of the whole tone curve',
  'look.contrastHighlight': 'how hard bright areas roll off; lower keeps skies and lit faces from clipping',
  'look.contrastShadow': 'how deep dark areas go; lower lifts shadows for a faded look',
  'look.sharpness': 'edge contrast; high values show skin texture',
  'look.shading': 'darkens or brightens the corners',
  'look.clarity': 'local contrast; high values add grit, low values soften faces',
  'look.exposureBias': 'camera exposure compensation in EV stops',
  'look.grain': 'adds film-like noise',
  'look.toning': 'tints the whole picture',
  'look.filterEffect': 'color filter response before monochrome conversion',
  'look.chromeEffect': 'deepens and adds tonal gradation to strongly saturated colours',
  'look.chromeBlue': 'deepens blue skies and saturated blue tones',
  'look.dynamicRange': 'extends highlight headroom by underexposing and lifting midtones',
};

function coerceDiffVal(value: string | number | null | undefined): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

function formatDiffValue(value: string | number | null | undefined, field: string): string {
  if (value === null || value === undefined) return 'unset';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'unset';
    if (field === 'wb.kelvin') return `${value}K`;
    if (field === 'look.exposureBias') return `${value > 0 ? '+' : ''}${value.toFixed(1)} EV`;
    return value > 0 ? `+${value}` : `${value}`;
  }
  return value;
}

/**
 * Structured field-by-field diff between two RecipeV1 objects with numeric deltas
 * and plain-English explanations of what each change does to the picture.
 * Safely guards optional/undefined fields so `"undefined"` is never rendered.
 */
export function diffRecipes(oldRecipe: RecipeV1, newRecipe: RecipeV1): readonly RecipeDiffItem[] {
  const oldCam = CAMERAS[oldRecipe.camera];
  const newCam = CAMERAS[newRecipe.camera];
  const shiftALabel = newCam
    ? `WB Shift (${newCam.wbShiftLabels.aNegative}/${newCam.wbShiftLabels.aPositive})`
    : 'WB Shift A';
  const shiftGLabel = newCam
    ? `WB Shift (${newCam.wbShiftLabels.gNegative}/${newCam.wbShiftLabels.gPositive})`
    : 'WB Shift G';

  const specs: readonly (readonly [
    string,
    string,
    string | number | null | undefined,
    string | number | null | undefined,
  ])[] = [
    ['camera', 'Camera', oldCam?.label ?? oldRecipe.camera, newCam?.label ?? newRecipe.camera],
    ['look.effect', 'Base Profile', oldRecipe.look?.effect, newRecipe.look?.effect],
    ['wb.mode', 'WB Mode', oldRecipe.wb?.mode, newRecipe.wb?.mode],
    ['wb.kelvin', 'WB Kelvin', oldRecipe.wb?.kelvin, newRecipe.wb?.kelvin],
    ['wb.shift.a', shiftALabel, oldRecipe.wb?.shift?.a, newRecipe.wb?.shift?.a],
    ['wb.shift.g', shiftGLabel, oldRecipe.wb?.shift?.g, newRecipe.wb?.shift?.g],
    ['look.saturation', newCam?.brand === 'fujifilm' ? 'Color' : 'Saturation', oldRecipe.look?.saturation, newRecipe.look?.saturation],
    ['look.hue', 'Hue', oldRecipe.look?.hue, newRecipe.look?.hue],
    ['look.highLowKey', 'High / Low Key', oldRecipe.look?.highLowKey, newRecipe.look?.highLowKey],
    ['look.contrast', 'Contrast', oldRecipe.look?.contrast, newRecipe.look?.contrast],
    ['look.contrastHighlight', 'Highlights', oldRecipe.look?.contrastHighlight, newRecipe.look?.contrastHighlight],
    ['look.contrastShadow', 'Shadows', oldRecipe.look?.contrastShadow, newRecipe.look?.contrastShadow],
    ['look.sharpness', 'Sharpness', oldRecipe.look?.sharpness, newRecipe.look?.sharpness],
    ['look.shading', 'Shading', oldRecipe.look?.shading, newRecipe.look?.shading],
    ['look.clarity', 'Clarity', oldRecipe.look?.clarity, newRecipe.look?.clarity],
    ['look.exposureBias', 'Exposure Bias', oldRecipe.look?.exposureBias, newRecipe.look?.exposureBias],
    ['look.grain', 'Grain', oldRecipe.look?.grain, newRecipe.look?.grain],
    ['look.toning', 'Toning', oldRecipe.look?.toning, newRecipe.look?.toning],
    ['look.filterEffect', 'Filter Effect', oldRecipe.look?.filterEffect, newRecipe.look?.filterEffect],
    ['look.chromeEffect', 'Color Chrome', oldRecipe.look?.chromeEffect, newRecipe.look?.chromeEffect],
    ['look.chromeBlue', 'Color Chrome Blue', oldRecipe.look?.chromeBlue, newRecipe.look?.chromeBlue],
    ['look.dynamicRange', 'Dynamic Range', oldRecipe.look?.dynamicRange, newRecipe.look?.dynamicRange],
  ];

  const items: RecipeDiffItem[] = [];
  for (const [field, label, rawBefore, rawAfter] of specs) {
    const before = coerceDiffVal(rawBefore);
    const after = coerceDiffVal(rawAfter);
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
