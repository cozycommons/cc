import { z } from 'zod';
import { sha256Hex } from './sha256.ts';

export const CAMERA_IDS = ['ricoh-gr4', 'ricoh-gr3', 'fuji-x100v', 'fuji-x'] as const;
export type CameraId = (typeof CAMERA_IDS)[number];

export type CameraBrand = 'ricoh' | 'fujifilm';

export interface NumericRange {
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

export interface CameraDefinition {
  readonly id: CameraId;
  readonly brand: CameraBrand;
  readonly label: string;
  readonly shortLabel: string;
  readonly effects: readonly string[];
  readonly wbModes: readonly string[];
  readonly wbShiftRange: {
    readonly a: NumericRange;
    readonly g: NumericRange;
  };
  readonly wbShiftLabels: {
    readonly aPositive: string;
    readonly aNegative: string;
    readonly gPositive: string;
    readonly gNegative: string;
  };
  readonly lookRanges: {
    readonly saturation: NumericRange;
    readonly hue?: NumericRange;
    readonly highLowKey?: NumericRange;
    readonly contrast: NumericRange;
    readonly contrastHighlight: NumericRange;
    readonly contrastShadow: NumericRange;
    readonly sharpness: NumericRange;
    readonly shading?: NumericRange;
    readonly clarity: NumericRange;
    readonly exposureBias: NumericRange;
  };
  readonly supportsGrain: boolean;
  readonly grainOptions: readonly string[];
  readonly supportsChromeEffect: boolean;
  readonly supportsChromeBlue: boolean;
  readonly dynamicRangeOptions: readonly string[];
  readonly supportsGrkitTxt: boolean;
}

const RICOH_BASE_EFFECTS = [
  'Standard',
  'Vivid',
  'Monotone',
  'Soft Monotone',
  'Hard Monotone',
  'Hi-Contrast B&W',
  'Positive Film',
  'Bleach Bypass',
  'Retro',
  'HDR Tone',
  'Cross Processing',
  'Negative Film',
] as const;

const RICOH_GR4_EFFECTS = [
  ...RICOH_BASE_EFFECTS,
  'Cinema (Yellow)',
  'Cinema (Green)',
] as const;

const RICOH_WB_MODES = [
  'Auto',
  'Auto White Priority',
  'Auto Warmth Priority',
  'Multi Auto',
  'Daylight',
  'Shade',
  'Cloudy',
  'Fluorescent D',
  'Fluorescent N',
  'Fluorescent W',
  'Fluorescent L',
  'Tungsten',
  'CTE',
  'Manual',
  'Color Temp',
] as const;

const FUJI_X100V_EFFECTS = [
  'PROVIA/Standard',
  'Velvia/Vivid',
  'ASTIA/Soft',
  'Classic Chrome',
  'PRO Neg. Hi',
  'PRO Neg. Std',
  'Classic Neg.',
  'ETERNA/Cinema',
  'ACROS',
  'Monochrome',
  'Sepia',
] as const;

const FUJI_X_EFFECTS = [
  ...FUJI_X100V_EFFECTS,
  'Nostalgic Neg.',
  'REALA ACE',
  'ETERNA Bleach Bypass',
] as const;

const FUJI_WB_MODES = [
  'Auto',
  'Auto Ambience Priority',
  'Auto White Priority',
  'Daylight',
  'Shade',
  'Fluorescent 1',
  'Fluorescent 2',
  'Fluorescent 3',
  'Incandescent',
  'Underwater',
  'Kelvin',
] as const;

export const CAMERAS: Readonly<Record<CameraId, CameraDefinition>> = {
  'ricoh-gr4': {
    id: 'ricoh-gr4',
    brand: 'ricoh',
    label: 'Ricoh GR IV',
    shortLabel: 'GR IV',
    effects: RICOH_GR4_EFFECTS,
    wbModes: RICOH_WB_MODES,
    wbShiftRange: {
      a: { min: -14, max: 14, step: 1 },
      g: { min: -14, max: 14, step: 1 },
    },
    wbShiftLabels: {
      aPositive: 'A',
      aNegative: 'B',
      gPositive: 'M',
      gNegative: 'G',
    },
    lookRanges: {
      saturation: { min: -4, max: 4, step: 1 },
      hue: { min: -4, max: 4, step: 1 },
      highLowKey: { min: -4, max: 4, step: 1 },
      contrast: { min: -4, max: 4, step: 1 },
      contrastHighlight: { min: -4, max: 4, step: 1 },
      contrastShadow: { min: -4, max: 4, step: 1 },
      sharpness: { min: -4, max: 4, step: 1 },
      shading: { min: -4, max: 4, step: 1 },
      clarity: { min: -4, max: 4, step: 1 },
      exposureBias: { min: -3, max: 3, step: 0.3 },
    },
    supportsGrain: true,
    grainOptions: ['Off', 'Weak', 'Medium', 'Strong'],
    supportsChromeEffect: false,
    supportsChromeBlue: false,
    dynamicRangeOptions: ['Off', 'Auto', 'Low', 'Medium', 'High'],
    supportsGrkitTxt: true,
  },
  'ricoh-gr3': {
    id: 'ricoh-gr3',
    brand: 'ricoh',
    label: 'Ricoh GR III',
    shortLabel: 'GR III',
    effects: RICOH_BASE_EFFECTS,
    wbModes: RICOH_WB_MODES,
    wbShiftRange: {
      a: { min: -14, max: 14, step: 1 },
      g: { min: -14, max: 14, step: 1 },
    },
    wbShiftLabels: {
      aPositive: 'A',
      aNegative: 'B',
      gPositive: 'M',
      gNegative: 'G',
    },
    lookRanges: {
      saturation: { min: -4, max: 4, step: 1 },
      hue: { min: -4, max: 4, step: 1 },
      highLowKey: { min: -4, max: 4, step: 1 },
      contrast: { min: -4, max: 4, step: 1 },
      contrastHighlight: { min: -4, max: 4, step: 1 },
      contrastShadow: { min: -4, max: 4, step: 1 },
      sharpness: { min: -4, max: 4, step: 1 },
      shading: { min: -4, max: 4, step: 1 },
      clarity: { min: -4, max: 4, step: 1 },
      exposureBias: { min: -3, max: 3, step: 0.3 },
    },
    supportsGrain: false,
    grainOptions: ['Off'],
    supportsChromeEffect: false,
    supportsChromeBlue: false,
    dynamicRangeOptions: ['Off', 'Auto', 'Low', 'Medium', 'High'],
    supportsGrkitTxt: true,
  },
  'fuji-x100v': {
    id: 'fuji-x100v',
    brand: 'fujifilm',
    label: 'Fujifilm X100V',
    shortLabel: 'X100V',
    effects: FUJI_X100V_EFFECTS,
    wbModes: FUJI_WB_MODES,
    wbShiftRange: {
      a: { min: -9, max: 9, step: 1 },
      g: { min: -9, max: 9, step: 1 },
    },
    wbShiftLabels: {
      aPositive: 'R',
      aNegative: 'C',
      gPositive: 'B',
      gNegative: 'Y',
    },
    lookRanges: {
      saturation: { min: -4, max: 4, step: 1 },
      contrast: { min: -4, max: 4, step: 1 },
      contrastHighlight: { min: -2, max: 4, step: 1 },
      contrastShadow: { min: -2, max: 4, step: 1 },
      sharpness: { min: -4, max: 4, step: 1 },
      clarity: { min: -5, max: 5, step: 1 },
      exposureBias: { min: -3, max: 3, step: 0.3 },
    },
    supportsGrain: true,
    grainOptions: ['Off', 'Weak Small', 'Weak Large', 'Strong Small', 'Strong Large'],
    supportsChromeEffect: true,
    supportsChromeBlue: true,
    dynamicRangeOptions: ['Auto', 'DR100', 'DR200', 'DR400'],
    supportsGrkitTxt: false,
  },
  'fuji-x': {
    id: 'fuji-x',
    brand: 'fujifilm',
    label: 'Fujifilm X-Series',
    shortLabel: 'Fuji X',
    effects: FUJI_X_EFFECTS,
    wbModes: FUJI_WB_MODES,
    wbShiftRange: {
      a: { min: -9, max: 9, step: 1 },
      g: { min: -9, max: 9, step: 1 },
    },
    wbShiftLabels: {
      aPositive: 'R',
      aNegative: 'C',
      gPositive: 'B',
      gNegative: 'Y',
    },
    lookRanges: {
      saturation: { min: -4, max: 4, step: 1 },
      contrast: { min: -4, max: 4, step: 1 },
      contrastHighlight: { min: -2, max: 4, step: 1 },
      contrastShadow: { min: -2, max: 4, step: 1 },
      sharpness: { min: -4, max: 4, step: 1 },
      clarity: { min: -5, max: 5, step: 1 },
      exposureBias: { min: -3, max: 3, step: 0.3 },
    },
    supportsGrain: true,
    grainOptions: ['Off', 'Weak Small', 'Weak Large', 'Strong Small', 'Strong Large'],
    supportsChromeEffect: true,
    supportsChromeBlue: true,
    dynamicRangeOptions: ['Auto', 'DR100', 'DR200', 'DR400'],
    supportsGrkitTxt: false,
  },
};

export const CAMERA_LIST: readonly CameraDefinition[] = CAMERA_IDS.map((id) => CAMERAS[id]);

export const GRAIN_OPTIONS = [
  'Off',
  'Weak',
  'Medium',
  'Strong',
  'Weak Small',
  'Weak Large',
  'Strong Small',
  'Strong Large',
] as const;

export const TOGGLE_STRENGTH_OPTIONS = ['Off', 'Weak', 'Strong'] as const;
export const TONING_OPTIONS = ['Off', 'Sepia', 'Warm', 'Cool', 'Green', 'Magenta'] as const;
export const FILTER_EFFECT_OPTIONS = ['Off', 'Yellow', 'Orange', 'Red', 'Green'] as const;

export const RecipeLookSchema = z.object({
  effect: z.string().trim().min(1).max(64),
  saturation: z.number().min(-4).max(4).optional().default(0),
  hue: z.number().min(-4).max(4).optional().default(0),
  highLowKey: z.number().min(-4).max(4).optional().default(0),
  contrast: z.number().min(-4).max(4).optional().default(0),
  contrastHighlight: z.number().min(-4).max(4).optional().default(0),
  contrastShadow: z.number().min(-4).max(4).optional().default(0),
  sharpness: z.number().min(-4).max(4).optional().default(0),
  shading: z.number().min(-4).max(4).optional().default(0),
  clarity: z.number().min(-5).max(5).optional().default(0),
  exposureBias: z.number().min(-3).max(3).optional().default(0),
  grain: z.enum(GRAIN_OPTIONS).optional().default('Off'),
  toning: z.enum(TONING_OPTIONS).optional().default('Off'),
  filterEffect: z.enum(FILTER_EFFECT_OPTIONS).optional().default('Off'),
  chromeEffect: z.enum(TOGGLE_STRENGTH_OPTIONS).optional().default('Off'),
  chromeBlue: z.enum(TOGGLE_STRENGTH_OPTIONS).optional().default('Off'),
  dynamicRange: z.string().trim().min(1).max(24).optional().default('Off'),
});

export const RecipeWbShiftSchema = z.object({
  a: z.number().int().min(-14).max(14).optional().default(0),
  g: z.number().int().min(-14).max(14).optional().default(0),
});

export const RecipeWbSchema = z.object({
  mode: z.string().trim().min(1).max(40),
  kelvin: z.number().int().min(2000).max(12000).nullable().optional().default(null),
  shift: RecipeWbShiftSchema.optional().default({ a: 0, g: 0 }),
});

export const RecipeV1Schema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  camera: z.enum(CAMERA_IDS),
  notes: z.string().max(400).optional().default(''),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).optional().default([]),
  look: RecipeLookSchema,
  wb: RecipeWbSchema,
});

export type RecipeLook = z.infer<typeof RecipeLookSchema>;
export type RecipeWbShift = z.infer<typeof RecipeWbShiftSchema>;
export type RecipeWb = z.infer<typeof RecipeWbSchema>;
export type RecipeV1 = z.infer<typeof RecipeV1Schema>;

export type RecipeFingerprint = string & { readonly __brand: 'RecipeFingerprint' };

export function isRecipeFingerprint(value: string): value is RecipeFingerprint {
  return /^rv1:[0-9a-f]{16}$/.test(value);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, entryValue] of entries) {
      if (entryValue !== undefined) {
        sorted[key] = sortDeep(entryValue);
      }
    }
    return sorted;
  }
  return value;
}

export interface PortableRecipeV1 {
  readonly schema: 'colorful.recipe.v1';
  readonly id: string;
  readonly name: string;
  readonly camera: CameraId;
  readonly look: Readonly<Record<string, string | number>>;
  readonly wb: {
    readonly mode: string;
    readonly kelvin?: number;
    readonly shift?: Readonly<Record<string, number>>;
  };
  readonly fingerprint: RecipeFingerprint;
}

const PORTABLE_OMIT_STRINGS = new Set(['Off']);

function isWireLookPayload(look: Record<string, unknown>): boolean {
  return 'image_control' in look || 'film_simulation' in look;
}

function toCanonicalLookAndWb(recipe: {
  readonly camera: CameraId;
  readonly look: Record<string, unknown>;
  readonly wb: {
    readonly mode: string;
    readonly kelvin?: number | null;
    readonly shift?: Record<string, number>;
  };
}): { readonly look: Record<string, string | number>; readonly wb: Record<string, unknown> } {
  const cam = CAMERAS[recipe.camera];
  const rawLook: Record<string, unknown> = {};

  if (isWireLookPayload(recipe.look)) {
    Object.assign(rawLook, recipe.look);
  } else {
    const l = recipe.look as Record<string, unknown>;
    if (cam.brand === 'ricoh') {
      if (typeof l.effect === 'string') rawLook.image_control = l.effect;
      if (l.saturation !== undefined) rawLook.saturation = l.saturation;
      if (l.hue !== undefined) rawLook.hue = l.hue;
      if (l.highLowKey !== undefined) rawLook.key = l.highLowKey;
      if (l.contrast !== undefined) rawLook.contrast = l.contrast;
      if (l.contrastHighlight !== undefined) rawLook.contrast_highlight = l.contrastHighlight;
      if (l.contrastShadow !== undefined) rawLook.contrast_shadow = l.contrastShadow;
      if (l.sharpness !== undefined) rawLook.sharpness = l.sharpness;
      if (l.shading !== undefined) rawLook.shading = l.shading;
      if (l.clarity !== undefined) rawLook.clarity = l.clarity;
      if (l.toning !== undefined) rawLook.toning = l.toning;
      if (l.filterEffect !== undefined) rawLook.filter_effect = l.filterEffect;
      if (typeof l.grain === 'string' && l.grain !== 'Off') {
        rawLook.grain = cam.id === 'ricoh-gr3' ? l.grain : 'On';
      }
    } else {
      if (typeof l.effect === 'string') rawLook.film_simulation = l.effect;
      if (l.saturation !== undefined) rawLook.color = l.saturation;
      if (l.contrastHighlight !== undefined) rawLook.highlight = l.contrastHighlight;
      if (l.contrastShadow !== undefined) rawLook.shadow = l.contrastShadow;
      if (l.sharpness !== undefined) rawLook.sharpness = l.sharpness;
      if (l.clarity !== undefined) rawLook.clarity = l.clarity;
      if (l.chromeEffect !== undefined) rawLook.color_chrome = l.chromeEffect;
      if (l.chromeBlue !== undefined) rawLook.color_chrome_blue = l.chromeBlue;
      if (l.dynamicRange !== undefined && l.dynamicRange !== 'Off') rawLook.dynamic_range = l.dynamicRange;
      if (typeof l.grain === 'string' && l.grain !== 'Off') {
        const [roughness, size] = l.grain.split(' ');
        if (roughness) rawLook.grain_roughness = roughness;
        if (size) rawLook.grain_size = size;
      }
    }
  }

  const normLook: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(rawLook)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number') {
      if (value === 0) continue;
      normLook[key] = value;
    } else if (typeof value === 'string') {
      if (PORTABLE_OMIT_STRINGS.has(value)) continue;
      normLook[key] = value;
    }
  }

  const normWb: Record<string, unknown> = {
    mode: recipe.wb.mode,
  };
  if (recipe.wb.kelvin !== null && recipe.wb.kelvin !== undefined) {
    normWb.kelvin = recipe.wb.kelvin;
  }

  const normShift: Record<string, number> = {};
  const shiftObj = recipe.wb.shift as Record<string, number | undefined> | undefined;
  if (shiftObj) {
    if ('a_b' in shiftObj || 'g_m' in shiftObj || 'r' in shiftObj || 'b' in shiftObj) {
      for (const [axis, val] of Object.entries(shiftObj)) {
        if (typeof val === 'number' && val !== 0) normShift[axis] = val;
      }
    } else if (cam.brand === 'ricoh') {
      if (typeof shiftObj.a === 'number' && shiftObj.a !== 0) normShift.a_b = shiftObj.a;
      if (typeof shiftObj.g === 'number' && shiftObj.g !== 0) normShift.g_m = shiftObj.g;
    } else {
      if (typeof shiftObj.a === 'number' && shiftObj.a !== 0) normShift.r = shiftObj.a;
      if (typeof shiftObj.g === 'number' && shiftObj.g !== 0) normShift.b = shiftObj.g;
    }
  }
  if (Object.keys(normShift).length > 0) {
    normWb.shift = normShift;
  }

  return { look: normLook, wb: normWb };
}

export function canonicalRecipePayload(
  recipe:
    | Pick<RecipeV1, 'camera' | 'look' | 'wb'>
    | {
        readonly camera: CameraId;
        readonly look: Record<string, unknown>;
        readonly wb: { readonly mode: string; readonly kelvin?: number | null; readonly shift?: Record<string, number> };
      },
): string {
  const { look, wb } = toCanonicalLookAndWb(recipe as {
    readonly camera: CameraId;
    readonly look: Record<string, unknown>;
    readonly wb: { readonly mode: string; readonly kelvin?: number | null; readonly shift?: Record<string, number> };
  });
  const canonicalObject = sortDeep({
    camera: recipe.camera,
    look,
    wb,
  });

  return JSON.stringify(canonicalObject);
}

export function fingerprintRecipe(
  recipe:
    | Pick<RecipeV1, 'camera' | 'look' | 'wb'>
    | {
        readonly camera: CameraId;
        readonly look: Record<string, unknown>;
        readonly wb: { readonly mode: string; readonly kelvin?: number | null; readonly shift?: Record<string, number> };
      },
): RecipeFingerprint {
  const canonical = canonicalRecipePayload(recipe);
  const digest = sha256Hex(canonical);
  const fp = `rv1:${digest.slice(0, 16)}`;
  if (!isRecipeFingerprint(fp)) {
    throw new Error('Failed to construct valid RecipeFingerprint');
  }
  return fp;
}

export function toPortableRecipeV1(recipe: RecipeV1): PortableRecipeV1 {
  const { look, wb } = toCanonicalLookAndWb(recipe as unknown as {
    readonly camera: CameraId;
    readonly look: Record<string, unknown>;
    readonly wb: { readonly mode: string; readonly kelvin?: number | null; readonly shift?: Record<string, number> };
  });
  return {
    schema: 'colorful.recipe.v1',
    id: recipe.id,
    name: recipe.name,
    camera: recipe.camera,
    look: sortDeep(look) as Record<string, string | number>,
    wb: sortDeep(wb) as PortableRecipeV1['wb'],
    fingerprint: fingerprintRecipe(recipe),
  };
}

export type ValidationResult =
  | { readonly ok: true; readonly recipe: RecipeV1; readonly fingerprint: RecipeFingerprint }
  | { readonly ok: false; readonly errors: readonly string[] };

export function validateRecipeV1(input: unknown): ValidationResult {
  const parsed = RecipeV1Schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'recipe'}: ${issue.message}`),
    };
  }
  const recipe = parsed.data;
  const cameraDef = CAMERAS[recipe.camera];
  const errors: string[] = [];

  if (!cameraDef.effects.includes(recipe.look.effect)) {
    errors.push(`look.effect: "${recipe.look.effect}" is not supported on ${cameraDef.label}`);
  }
  if (!cameraDef.wbModes.includes(recipe.wb.mode)) {
    errors.push(`wb.mode: "${recipe.wb.mode}" is not supported on ${cameraDef.label}`);
  }
  if (recipe.wb.shift.a < cameraDef.wbShiftRange.a.min || recipe.wb.shift.a > cameraDef.wbShiftRange.a.max) {
    errors.push(`wb.shift.a: ${recipe.wb.shift.a} is outside [${cameraDef.wbShiftRange.a.min}, ${cameraDef.wbShiftRange.a.max}] for ${cameraDef.label}`);
  }
  if (recipe.wb.shift.g < cameraDef.wbShiftRange.g.min || recipe.wb.shift.g > cameraDef.wbShiftRange.g.max) {
    errors.push(`wb.shift.g: ${recipe.wb.shift.g} is outside [${cameraDef.wbShiftRange.g.min}, ${cameraDef.wbShiftRange.g.max}] for ${cameraDef.label}`);
  }
  if ((recipe.wb.mode === 'Color Temp' || recipe.wb.mode === 'Kelvin') && recipe.wb.kelvin === null) {
    errors.push('wb.kelvin: manual Kelvin temperature is required for manual color temp WB mode');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    recipe,
    fingerprint: fingerprintRecipe(recipe),
  };
}

export type CompatibilitySeverity = 'info' | 'warning' | 'error';
export type CompatibilityStatus = 'native' | 'compatible' | 'adapted' | 'incompatible';

export interface CompatibilityIssue {
  readonly severity: CompatibilitySeverity;
  readonly field: string;
  readonly message: string;
  readonly suggestion?: string;
}

export interface CompatibilityReport {
  readonly sourceCamera: CameraId;
  readonly targetCamera: CameraId;
  readonly status: CompatibilityStatus;
  readonly compatible: boolean;
  readonly issues: readonly CompatibilityIssue[];
}

export function checkCameraCompatibility(recipe: RecipeV1, targetCamera: CameraId): CompatibilityReport {
  const target = CAMERAS[targetCamera];
  const issues: CompatibilityIssue[] = [];

  if (recipe.camera === targetCamera) {
    const check = validateRecipeV1(recipe);
    if (!check.ok) {
      for (const message of check.errors) {
        issues.push({ severity: 'error', field: message.split(':')[0] ?? 'recipe', message });
      }
      return {
        sourceCamera: recipe.camera,
        targetCamera,
        status: 'incompatible',
        compatible: false,
        issues,
      };
    }
    return {
      sourceCamera: recipe.camera,
      targetCamera,
      status: 'native',
      compatible: true,
      issues: [],
    };
  }

  if (!target.effects.includes(recipe.look.effect)) {
    const fallbackEffect = target.brand === 'ricoh' ? 'Positive Film' : 'Classic Chrome';
    issues.push({
      severity: 'error',
      field: 'look.effect',
      message: `"${recipe.look.effect}" is not available on ${target.label}.`,
      suggestion: `Map to "${fallbackEffect}" or export a 3D .cube LUT for identical rendering.`,
    });
  }

  if (!target.wbModes.includes(recipe.wb.mode)) {
    const fallbackWb = recipe.wb.mode === 'Color Temp' ? 'Kelvin' : recipe.wb.mode === 'Kelvin' ? 'Color Temp' : 'Daylight';
    issues.push({
      severity: 'warning',
      field: 'wb.mode',
      message: `WB mode "${recipe.wb.mode}" differs on ${target.label}.`,
      suggestion: `Use "${fallbackWb}" on ${target.shortLabel}.`,
    });
  }

  if (recipe.wb.shift.a < target.wbShiftRange.a.min || recipe.wb.shift.a > target.wbShiftRange.a.max) {
    issues.push({
      severity: 'warning',
      field: 'wb.shift.a',
      message: `WB shift A/R (${recipe.wb.shift.a}) exceeds ${target.shortLabel} range (${target.wbShiftRange.a.min}..${target.wbShiftRange.a.max}).`,
      suggestion: `Clamp to ${Math.max(target.wbShiftRange.a.min, Math.min(target.wbShiftRange.a.max, recipe.wb.shift.a))}.`,
    });
  }

  if (recipe.wb.shift.g < target.wbShiftRange.g.min || recipe.wb.shift.g > target.wbShiftRange.g.max) {
    issues.push({
      severity: 'warning',
      field: 'wb.shift.g',
      message: `WB shift G/M (${recipe.wb.shift.g}) exceeds ${target.shortLabel} range (${target.wbShiftRange.g.min}..${target.wbShiftRange.g.max}).`,
      suggestion: `Clamp to ${Math.max(target.wbShiftRange.g.min, Math.min(target.wbShiftRange.g.max, recipe.wb.shift.g))}.`,
    });
  }

  if (recipe.look.grain !== 'Off' && !target.supportsGrain) {
    issues.push({
      severity: 'warning',
      field: 'look.grain',
      message: `${target.label} has no native in-camera grain control.`,
      suggestion: 'Grain will be omitted when dialed on camera.',
    });
  } else if (recipe.look.grain !== 'Off' && !target.grainOptions.includes(recipe.look.grain)) {
    issues.push({
      severity: 'info',
      field: 'look.grain',
      message: `Grain level "${recipe.look.grain}" maps to nearest ${target.shortLabel} grain step.`,
    });
  }

  if (recipe.look.hue !== 0 && !target.lookRanges.hue) {
    issues.push({
      severity: 'warning',
      field: 'look.hue',
      message: `${target.label} does not expose a dedicated Hue slider.`,
    });
  }

  if (recipe.look.highLowKey !== 0 && !target.lookRanges.highLowKey) {
    issues.push({
      severity: 'warning',
      field: 'look.highLowKey',
      message: `${target.label} does not expose High/Low Key adjustment.`,
      suggestion: 'Approximate with exposure bias and shadow/highlight tone.',
    });
  }

  if (recipe.look.shading !== 0 && !target.lookRanges.shading) {
    issues.push({
      severity: 'info',
      field: 'look.shading',
      message: `${target.label} does not expose peripheral shading control.`,
    });
  }

  if (recipe.look.chromeEffect !== 'Off' && !target.supportsChromeEffect) {
    issues.push({
      severity: 'warning',
      field: 'look.chromeEffect',
      message: `${target.label} does not support Color Chrome Effect.`,
    });
  }

  if (recipe.look.chromeBlue !== 'Off' && !target.supportsChromeBlue) {
    issues.push({
      severity: 'warning',
      field: 'look.chromeBlue',
      message: `${target.label} does not support Color Chrome FX Blue.`,
    });
  }

  if (
    recipe.look.clarity < target.lookRanges.clarity.min ||
    recipe.look.clarity > target.lookRanges.clarity.max
  ) {
    issues.push({
      severity: 'warning',
      field: 'look.clarity',
      message: `Clarity (${recipe.look.clarity}) will clamp to ${target.shortLabel} range (${target.lookRanges.clarity.min}..${target.lookRanges.clarity.max}).`,
    });
  }

  if (
    recipe.look.contrastHighlight < target.lookRanges.contrastHighlight.min ||
    recipe.look.contrastHighlight > target.lookRanges.contrastHighlight.max
  ) {
    issues.push({
      severity: 'warning',
      field: 'look.contrastHighlight',
      message: `Highlight tone (${recipe.look.contrastHighlight}) exceeds ${target.shortLabel} range (${target.lookRanges.contrastHighlight.min}..${target.lookRanges.contrastHighlight.max}).`,
    });
  }

  if (
    recipe.look.contrastShadow < target.lookRanges.contrastShadow.min ||
    recipe.look.contrastShadow > target.lookRanges.contrastShadow.max
  ) {
    issues.push({
      severity: 'warning',
      field: 'look.contrastShadow',
      message: `Shadow tone (${recipe.look.contrastShadow}) exceeds ${target.shortLabel} range (${target.lookRanges.contrastShadow.min}..${target.lookRanges.contrastShadow.max}).`,
    });
  }

  const hasError = issues.some((issue) => issue.severity === 'error');
  const hasWarning = issues.some((issue) => issue.severity === 'warning');

  let status: CompatibilityStatus;
  if (hasError) {
    status = 'incompatible';
  } else if (hasWarning) {
    status = 'adapted';
  } else {
    status = 'compatible';
  }

  return {
    sourceCamera: recipe.camera,
    targetCamera,
    status,
    compatible: !hasError,
    issues,
  };
}

export function adaptRecipeToCamera(recipe: RecipeV1, targetCamera: CameraId): RecipeV1 {
  const target = CAMERAS[targetCamera];
  const clamp = (value: number, range: NumericRange): number =>
    Math.max(range.min, Math.min(range.max, value));

  const nextEffect = target.effects.includes(recipe.look.effect)
    ? recipe.look.effect
    : target.brand === 'ricoh'
      ? 'Positive Film'
      : 'Classic Chrome';

  let nextWbMode = recipe.wb.mode;
  if (!target.wbModes.includes(nextWbMode)) {
    if (nextWbMode === 'Color Temp' && target.wbModes.includes('Kelvin')) {
      nextWbMode = 'Kelvin';
    } else if (nextWbMode === 'Kelvin' && target.wbModes.includes('Color Temp')) {
      nextWbMode = 'Color Temp';
    } else {
      nextWbMode = 'Daylight';
    }
  }

  const nextGrain = target.supportsGrain && target.grainOptions.includes(recipe.look.grain)
    ? recipe.look.grain
    : 'Off';

  const nextDynamicRange = target.dynamicRangeOptions.includes(recipe.look.dynamicRange)
    ? recipe.look.dynamicRange
    : target.dynamicRangeOptions[0] ?? 'Off';

  return RecipeV1Schema.parse({
    ...recipe,
    camera: targetCamera,
    look: {
      ...recipe.look,
      effect: nextEffect,
      saturation: clamp(recipe.look.saturation, target.lookRanges.saturation),
      hue: target.lookRanges.hue ? clamp(recipe.look.hue, target.lookRanges.hue) : 0,
      highLowKey: target.lookRanges.highLowKey ? clamp(recipe.look.highLowKey, target.lookRanges.highLowKey) : 0,
      contrast: clamp(recipe.look.contrast, target.lookRanges.contrast),
      contrastHighlight: clamp(recipe.look.contrastHighlight, target.lookRanges.contrastHighlight),
      contrastShadow: clamp(recipe.look.contrastShadow, target.lookRanges.contrastShadow),
      sharpness: clamp(recipe.look.sharpness, target.lookRanges.sharpness),
      shading: target.lookRanges.shading ? clamp(recipe.look.shading, target.lookRanges.shading) : 0,
      clarity: clamp(recipe.look.clarity, target.lookRanges.clarity),
      exposureBias: clamp(recipe.look.exposureBias, target.lookRanges.exposureBias),
      grain: nextGrain,
      chromeEffect: target.supportsChromeEffect ? recipe.look.chromeEffect : 'Off',
      chromeBlue: target.supportsChromeBlue ? recipe.look.chromeBlue : 'Off',
      dynamicRange: nextDynamicRange,
    },
    wb: {
      mode: nextWbMode,
      kelvin: nextWbMode === 'Color Temp' || nextWbMode === 'Kelvin' ? (recipe.wb.kelvin ?? 5600) : null,
      shift: {
        a: Math.round(clamp(recipe.wb.shift.a, target.wbShiftRange.a)),
        g: Math.round(clamp(recipe.wb.shift.g, target.wbShiftRange.g)),
      },
    },
  });
}

export const STARTER_RECIPES: readonly RecipeV1[] = [
  RecipeV1Schema.parse({
    schemaVersion: 1,
    id: 'starter-clean-daylight-positive',
    name: 'Clean Daylight Positive',
    camera: 'ricoh-gr4',
    notes: 'Balanced daylight slide look with crisp neutral highlights and a light warm amber bias.',
    tags: ['daylight', 'positive', 'starter'],
    look: {
      effect: 'Positive Film',
      saturation: 1,
      hue: 0,
      highLowKey: 1,
      contrast: 1,
      contrastHighlight: -1,
      contrastShadow: 1,
      sharpness: 1,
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
      shift: { a: 2, g: -1 },
    },
  }),
  RecipeV1Schema.parse({
    schemaVersion: 1,
    id: 'starter-soft-street-negative',
    name: 'Soft Street Negative',
    camera: 'ricoh-gr3',
    notes: 'Gentle negative curve for open shade and street scenes with lifted shadows and soft micro-contrast.',
    tags: ['street', 'negative', 'starter'],
    look: {
      effect: 'Negative Film',
      saturation: -1,
      hue: 0,
      highLowKey: 0,
      contrast: -1,
      contrastHighlight: -2,
      contrastShadow: -1,
      sharpness: 0,
      shading: -1,
      clarity: -1,
      exposureBias: 0.3,
      grain: 'Off',
      toning: 'Off',
      filterEffect: 'Off',
      chromeEffect: 'Off',
      chromeBlue: 'Off',
      dynamicRange: 'Off',
    },
    wb: {
      mode: 'Shade',
      kelvin: null,
      shift: { a: -1, g: 2 },
    },
  }),
  RecipeV1Schema.parse({
    schemaVersion: 1,
    id: 'starter-neutral-chrome-everyday',
    name: 'Neutral Chrome Everyday',
    camera: 'fuji-x100v',
    notes: 'Restrained everyday documentary palette with muted primaries, deep skies, and subtle shadow weight.',
    tags: ['everyday', 'chrome', 'starter'],
    look: {
      effect: 'Classic Chrome',
      saturation: -1,
      hue: 0,
      highLowKey: 0,
      contrast: 0,
      contrastHighlight: -1,
      contrastShadow: 1,
      sharpness: 0,
      shading: 0,
      clarity: 0,
      exposureBias: 0,
      grain: 'Weak Small',
      toning: 'Off',
      filterEffect: 'Off',
      chromeEffect: 'Weak',
      chromeBlue: 'Weak',
      dynamicRange: 'DR200',
    },
    wb: {
      mode: 'Auto',
      kelvin: null,
      shift: { a: 2, g: -1 },
    },
  }),
];
