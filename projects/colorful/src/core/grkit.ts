/**
 * GRKit v1.6.0 bit-packed RECIPES.TXT encoder and parser.
 *
 * Format constants, word layouts, and lookup tables are derived from
 * ahonn/grkit tag v1.6.0 (licensed under the MIT License; do not copy from
 * later AGPL-3.0 upstream branches):
 *
 * MIT License
 *
 * Copyright (c) 2026 ahonn
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { CAMERAS, RecipeV1Schema, type CameraId, type RecipeV1 } from './recipeV1.ts';

// Upstream ahonn/grkit@v1.6.0 constants (crates/grkit-core/src/abi.rs, runtime/state.rs, recipes/layout.rs)
export const GRKIT_RECIPE_SLOTS = 64;
export const GRKIT_RECIPE_ON_MAX = 40;
export const GRKIT_RECIPE_WORDS = 6;
export const GRKIT_RECIPE_NAME_CHARS = 16;
export const GRKIT_RECIPE_NAME_WORDS = 4;

export const GRKIT_STATE_MAX_BYTES = 16384;
export const GRKIT_RECIPE_KEY_BASE = 991_000_000;
export const GRKIT_RECIPE_KEY_STRIDE = 100;
export const GRKIT_RECIPE_NAME_KEY_BASE = GRKIT_RECIPE_KEY_BASE + 50 * GRKIT_RECIPE_KEY_STRIDE; // 991_005_000
export const GRKIT_RECIPE_IMPORTED_KEY = GRKIT_RECIPE_KEY_BASE + 90 * GRKIT_RECIPE_KEY_STRIDE; // 991_009_000
export const GRKIT_RECIPE_ID_KEY_BASE = GRKIT_RECIPE_IMPORTED_KEY + 1; // 991_009_001

export const GRKIT_VALUE_BITS = 29;
export const GRKIT_WORD_LIMIT = 1 << GRKIT_VALUE_BITS; // 536_870_912
export const GRKIT_RECIPE_VALUE_MAX = GRKIT_WORD_LIMIT - 1; // 536_870_911
export const GRKIT_RECIPE_ID_MAX = GRKIT_RECIPE_VALUE_MAX - 2; // 536_870_909

export const GRKIT_FN_WORD = 1;
export const GRKIT_NATIVE_WORD = 2;
export const GRKIT_EXTRA_WORD = 3;
export const GRKIT_MODULE_WORD = 4;
export const GRKIT_SETTINGS_WORD = 5;

// Word 0 bit layout
export const GRKIT_LOOK_MASK = 3;
export const GRKIT_LOOK_KEPT = 0;
export const GRKIT_LOOK_OFF = 1;
export const GRKIT_LOOK_EFFECT = 2;
export const GRKIT_GRAIN_HELD = 4;
export const GRKIT_GRAIN_LEVEL_SHIFT = 3;
export const GRKIT_GRAIN_LEVEL_MASK = 7;
export const GRKIT_GRAIN_SIZE_SHIFT = 6;
export const GRKIT_GRAIN_SIZE_MASK = 3;
export const GRKIT_CODE_SHIFT = 8;
export const GRKIT_CODE_MASK = 0x7fff;
export const GRKIT_NUMBER_SHIFT = 23;
export const GRKIT_NUMBER_MAX = 15;
export const GRKIT_USED = 1 << 27;
export const GRKIT_HIDDEN = 1 << 28;

// Word 2 bit layout
export const GRKIT_TYPE_SHIFT = 0;
export const GRKIT_TYPE_MASK = 31;
export const GRKIT_TONE_SHIFT = 5;
export const GRKIT_TONE_MASK = 15;
export const GRKIT_INTENSITY_SHIFT = 9;
export const GRKIT_INTENSITY_MASK = 3;
export const GRKIT_FILTER_SHIFT = 11;
export const GRKIT_FILTER_MASK = 7;
export const GRKIT_MODE_SHIFT = 14;
export const GRKIT_MODE_MASK = 31;
export const GRKIT_BA_SHIFT = 19;
export const GRKIT_GM_SHIFT = 24;
export const GRKIT_SHIFT_MASK = 31;

// Word 3 bit layout
export const GRKIT_TEMPERATURE_MASK = 1023;
export const GRKIT_CORRECTION_SHIFT = 10;
export const GRKIT_CORRECTION_BITS = 3;
export const GRKIT_CORRECTION_MASK = 7;
export const GRKIT_NATIVE_GRAIN_SHIFT = 22;
export const GRKIT_NATIVE_GRAIN_MASK = 3;
export const GRKIT_NATIVE_GRAIN_SIZE_SHIFT = 24;
export const GRKIT_NATIVE_GRAIN_SIZE_MASK = 3;
export const GRKIT_SOLARIZATION_SHIFT = 26;
export const GRKIT_SOLARIZATION_MASK = 7;

// Word 4 bit layout
export const GRKIT_EV_SHIFT = 9;
export const GRKIT_EV_MASK = 63;
export const GRKIT_EV_ZERO = 31;
export const GRKIT_ISO_SHIFT = 15;
export const GRKIT_ISO_MASK = 63;
export const GRKIT_METERING_SHIFT = 21;
export const GRKIT_METERING_MASK = 7;
export const GRKIT_ND_SHIFT = 24;
export const GRKIT_ND_MASK = 3;
export const GRKIT_OFF = 1 << 28;

export const GRKIT_TEMPERATURE_MIN = 2500;
export const GRKIT_TEMPERATURE_MAX = 10000;
export const GRKIT_TEMPERATURE_STEP = 10;
export const GRKIT_NEUTRAL_LEVEL = 4;
export const GRKIT_NEUTRAL_SHIFT = 14;
export const GRKIT_SHIFT_COUNT = 29;
export const GRKIT_GRAIN_LEVELS = 5;
export const GRKIT_GRAIN_SIZES = 4;
export const GRKIT_EXPOSURE_THIRDS_MAX = 15;

export type GrkitFamily = 'gr3' | 'gr4' | 'gr4Monochrome';

export type GrkitMetering = 'multi' | 'center' | 'spot' | 'highlight';
export type GrkitNd = 'auto' | 'on' | 'off';

interface ModuleSettingSpec {
  readonly name: string;
  readonly values: number;
  readonly colorOnly: boolean;
  readonly withPrevious: boolean;
  readonly word: number;
  readonly shift: number;
  readonly mask: number;
}

const MODULE_SETTINGS: readonly ModuleSettingSpec[] = [
  { name: 'GLOW.BLOOM', values: 4, colorOnly: false, withPrevious: false, word: GRKIT_MODULE_WORD, shift: 0, mask: 3 },
  { name: 'GLOW.HALATION', values: 4, colorOnly: false, withPrevious: false, word: GRKIT_MODULE_WORD, shift: 3, mask: 3 },
  { name: 'GLOW.HALATION_COLOR', values: 4, colorOnly: true, withPrevious: false, word: GRKIT_MODULE_WORD, shift: 6, mask: 3 },
  { name: 'CORE.BORDER', values: 4, colorOnly: false, withPrevious: false, word: GRKIT_SETTINGS_WORD, shift: 0, mask: 7 },
  { name: 'CORE.BORDER_COLOR', values: 2, colorOnly: false, withPrevious: true, word: GRKIT_SETTINGS_WORD, shift: 4, mask: 1 },
];

const LEVEL_FIRMWARE_KEYS = [
  'Saturation',
  'ColorHue',
  'ImageKey',
  'Contrast',
  'ContrastHighLight',
  'ContrastShadow',
  'Sharpness',
  'Shading',
  'ClarityControl',
] as const;

const LEVEL_LABELS = ['M4', 'M3', 'M2', 'M1', 'OFF', 'P1', 'P2', 'P3', 'P4'] as const;

const PARAMETER_LABELS: Readonly<Record<string, readonly [number, readonly string[]]>> = {
  ColorToneMonotone: [0, ['OFF', 'Sepia', 'Red', 'Green', 'Blue', 'Purple']],
  ColorToneBleechBypass: [1, ['Normal', 'Cool', 'Warm']],
  ColorToneRetro: [0, LEVEL_LABELS],
  ColorToneHdrIntense: [0, ['OFF', 'BW', 'Sepia']],
  HdrIntense: [1, ['Low', 'Mid', 'High']],
  ColorToneCrossProcess: [0, ['Basic', 'Magenta', 'Yellow']],
  ColorToneCinema: [0, ['Low', 'Mid', 'High']],
  FilterEffectCustom: [0, ['OFF', 'Custom1', 'Custom2', 'Custom3', 'Custom4']],
  SolarizationType: [0, ['TYPE1', 'TYPE2', 'TYPE3']],
};

const NINE = new Set<string>(LEVEL_FIRMWARE_KEYS);
const MONO_LEVELS = new Set<string>(LEVEL_FIRMWARE_KEYS.filter((k) => k !== 'Saturation' && k !== 'ColorHue'));
const GRAIN_GR3 = new Set<string>(['Particle']);
const GRAIN_GR4 = new Set<string>(['Particle', 'ParticleSize', 'ParticleStrength']);

function union(...sets: readonly Set<string>[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of sets) {
    for (const v of s) out.add(v);
  }
  return out;
}

function diff(base: ReadonlySet<string>, remove: readonly string[]): Set<string> {
  const out = new Set<string>(base);
  for (const k of remove) out.delete(k);
  return out;
}

const MONO_GR4_PARAMS = union(MONO_LEVELS, new Set(['ColorToneMonotone']), GRAIN_GR4);

export interface GrkitImageTypeSpec {
  readonly index: number;
  readonly label: string;
  readonly colorfulName: string | null;
  readonly monochrome: boolean;
  readonly gr3Params: ReadonlySet<string> | null;
  readonly gr4Params: ReadonlySet<string> | null;
  readonly overrides?: Readonly<Record<string, readonly [number, readonly string[]]>>;
}

export const GRKIT_IMAGE_TYPES: readonly GrkitImageTypeSpec[] = [
  { index: 0, label: 'Standard', colorfulName: 'Standard', monochrome: false, gr3Params: NINE, gr4Params: NINE },
  { index: 1, label: 'Vivid', colorfulName: 'Vivid', monochrome: false, gr3Params: NINE, gr4Params: NINE },
  {
    index: 2,
    label: 'MonotoneGR',
    colorfulName: 'Monotone',
    monochrome: false,
    gr3Params: union(MONO_LEVELS, new Set(['ColorToneMonotone', 'FilterEffectCustom']), GRAIN_GR3),
    gr4Params: union(MONO_LEVELS, new Set(['ColorToneMonotone', 'FilterEffectCustom']), GRAIN_GR4),
  },
  {
    index: 3,
    label: 'SoftMonotone',
    colorfulName: 'Soft Monotone',
    monochrome: false,
    gr3Params: union(diff(MONO_LEVELS, ['ClarityControl']), new Set(['ColorToneMonotone', 'FilterEffectCustom']), GRAIN_GR3),
    gr4Params: union(diff(MONO_LEVELS, ['ClarityControl']), new Set(['ColorToneMonotone', 'FilterEffectCustom']), GRAIN_GR4),
  },
  {
    index: 4,
    label: 'HardMonotone',
    colorfulName: 'Hard Monotone',
    monochrome: false,
    gr3Params: union(MONO_LEVELS, new Set(['ColorToneMonotone']), GRAIN_GR3),
    gr4Params: union(MONO_LEVELS, new Set(['ColorToneMonotone']), GRAIN_GR4),
  },
  {
    index: 5,
    label: 'HighContrastBW',
    colorfulName: 'Hi-Contrast B&W',
    monochrome: false,
    gr3Params: union(MONO_LEVELS, new Set(['ColorToneMonotone', 'FilterEffectCustom']), GRAIN_GR3),
    gr4Params: union(MONO_LEVELS, new Set(['ColorToneMonotone', 'FilterEffectCustom']), GRAIN_GR4),
  },
  {
    index: 6,
    label: 'NegativeFilm',
    colorfulName: 'Negative Film',
    monochrome: false,
    gr3Params: union(NINE, GRAIN_GR3),
    gr4Params: union(NINE, GRAIN_GR4),
  },
  {
    index: 7,
    label: 'PositiveFilm',
    colorfulName: 'Positive Film',
    monochrome: false,
    gr3Params: NINE,
    gr4Params: union(NINE, GRAIN_GR4),
  },
  {
    index: 8,
    label: 'BleechBypass_GR',
    colorfulName: 'Bleach Bypass',
    monochrome: false,
    gr3Params: union(NINE, new Set(['ColorToneBleechBypass'])),
    gr4Params: union(NINE, new Set(['ColorToneBleechBypass'])),
  },
  {
    index: 9,
    label: 'Retro',
    colorfulName: 'Retro',
    monochrome: false,
    gr3Params: union(NINE, new Set(['ColorToneRetro'])),
    gr4Params: union(NINE, new Set(['ColorToneRetro'])),
  },
  {
    index: 10,
    label: 'HdrCuisine',
    colorfulName: 'HDR Tone',
    monochrome: false,
    gr3Params: new Set(['Saturation', 'ColorHue', 'ColorToneHdrIntense', 'HdrIntense']),
    gr4Params: new Set(['Saturation', 'ColorHue', 'ColorToneHdrIntense', 'HdrIntense']),
  },
  {
    index: 11,
    label: 'CrossProcess',
    colorfulName: 'Cross Processing',
    monochrome: false,
    gr3Params: union(NINE, new Set(['ColorToneCrossProcess'])),
    gr4Params: union(NINE, new Set(['ColorToneCrossProcess'])),
  },
  {
    index: 12,
    label: 'CinemaYellow',
    colorfulName: 'Cinema (Yellow)',
    monochrome: false,
    gr3Params: null,
    gr4Params: union(NINE, new Set(['ColorToneCinema']), GRAIN_GR4),
  },
  {
    index: 13,
    label: 'CinemaGreen',
    colorfulName: 'Cinema (Green)',
    monochrome: false,
    gr3Params: null,
    gr4Params: union(NINE, new Set(['ColorToneCinema']), GRAIN_GR4),
  },
  { index: 14, label: 'MonochromeStandard', colorfulName: null, monochrome: true, gr3Params: null, gr4Params: MONO_GR4_PARAMS },
  {
    index: 15,
    label: 'MonochromeSoft',
    colorfulName: null,
    monochrome: true,
    gr3Params: null,
    gr4Params: diff(MONO_GR4_PARAMS, ['ClarityControl']),
  },
  { index: 16, label: 'MonochromeHighContrast', colorfulName: null, monochrome: true, gr3Params: null, gr4Params: MONO_GR4_PARAMS },
  { index: 17, label: 'MonochromeGrainy', colorfulName: null, monochrome: true, gr3Params: null, gr4Params: MONO_GR4_PARAMS },
  { index: 18, label: 'MonochromeSolid', colorfulName: null, monochrome: true, gr3Params: null, gr4Params: MONO_GR4_PARAMS },
  {
    index: 19,
    label: 'MonochromeHdrCuisine',
    colorfulName: null,
    monochrome: true,
    gr3Params: null,
    gr4Params: new Set(['ColorToneHdrIntense', 'HdrIntense']),
    overrides: { ColorToneHdrIntense: [0, ['OFF', '', 'Sepia']] },
  },
  {
    index: 20,
    label: 'MonochromeSolarization',
    colorfulName: null,
    monochrome: true,
    gr3Params: null,
    gr4Params: union(new Set(['ImageKey', 'Sharpness', 'ClarityControl', 'ColorToneMonotone', 'SolarizationType']), GRAIN_GR4),
  },
];

const IMAGE_TYPE_BY_COLORFUL = new Map<string, GrkitImageTypeSpec>(
  GRKIT_IMAGE_TYPES.filter((s) => s.colorfulName !== null).map((s) => [s.colorfulName!, s]),
);

export interface GrkitWbModeSpec {
  readonly index: number;
  readonly gr3Label: string | null;
  readonly gr4Label: string | null;
  readonly shifts: boolean;
  readonly colorfulName: string | null;
}

export const GRKIT_WB_MODES: readonly GrkitWbModeSpec[] = [
  { index: 0, gr3Label: 'Auto', gr4Label: 'AutoStandard', shifts: true, colorfulName: 'Auto' },
  { index: 1, gr3Label: 'Multi', gr4Label: null, shifts: true, colorfulName: 'Multi Auto' },
  { index: 2, gr3Label: null, gr4Label: 'AutoWarm', shifts: true, colorfulName: 'Auto Warmth Priority' },
  { index: 3, gr3Label: null, gr4Label: 'AutoWhite', shifts: true, colorfulName: 'Auto White Priority' },
  { index: 4, gr3Label: 'Daylight', gr4Label: 'Daylight', shifts: true, colorfulName: 'Daylight' },
  { index: 5, gr3Label: 'Shade', gr4Label: 'Shade', shifts: true, colorfulName: 'Shade' },
  { index: 6, gr3Label: 'Cloudiness', gr4Label: 'Cloudiness', shifts: true, colorfulName: 'Cloudy' },
  { index: 7, gr3Label: 'Flu_D', gr4Label: 'Flu_D', shifts: true, colorfulName: 'Fluorescent D' },
  { index: 8, gr3Label: 'Flu_N', gr4Label: 'Flu_N', shifts: true, colorfulName: 'Fluorescent N' },
  { index: 9, gr3Label: 'Flu_W', gr4Label: 'Flu_W', shifts: true, colorfulName: 'Fluorescent W' },
  { index: 10, gr3Label: 'Flu_L', gr4Label: 'Flu_L', shifts: true, colorfulName: 'Fluorescent L' },
  { index: 11, gr3Label: 'Tungsten', gr4Label: 'Tungsten', shifts: true, colorfulName: 'Tungsten' },
  { index: 12, gr3Label: 'Cte', gr4Label: 'Cte', shifts: true, colorfulName: 'CTE' },
  { index: 13, gr3Label: 'Manual1', gr4Label: 'Manual1', shifts: true, colorfulName: 'Manual' },
  { index: 14, gr3Label: 'ColorTemp1', gr4Label: 'ColorTemp1', shifts: true, colorfulName: 'Color Temp' },
  { index: 15, gr3Label: 'Custom1', gr4Label: 'Custom1', shifts: false, colorfulName: null },
  { index: 16, gr3Label: 'Custom2', gr4Label: 'Custom2', shifts: false, colorfulName: null },
  { index: 17, gr3Label: 'Custom3', gr4Label: 'Custom3', shifts: false, colorfulName: null },
];

export const GRKIT_COLOR_TEMPERATURE_MODE = 14;

const WB_INDEX_BY_NAME = new Map<string, number>([
  ...GRKIT_WB_MODES.filter((m) => m.colorfulName !== null).map((m): [string, number] => [m.colorfulName!, m.index]),
  ['Color Temperature', 14],
  ['Kelvin', 14],
  ['Auto Ambience Priority', 2],
  ['Incandescent', 11],
  ['Fluorescent 1', 7],
  ['Fluorescent 2', 8],
  ['Fluorescent 3', 9],
]);

const CORRECTION_LIMITS = [3, 5, 2, 6] as const;

export const GRKIT_ISO_STEPS = [
  100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000,
  5000, 6400, 8000, 10000, 12800, 16000, 20000, 25600, 32000, 40000, 51200, 64000, 80000, 102400,
  128000, 160000, 204800,
] as const;

const ISO_MAX: Readonly<Record<GrkitFamily, number>> = {
  gr3: 102_400,
  gr4: 204_800,
  gr4Monochrome: 204_800,
};

const METERING_VALUES: readonly GrkitMetering[] = ['multi', 'center', 'spot', 'highlight'];
const ND_VALUES: readonly GrkitNd[] = ['auto', 'on', 'off'];

export type NineTuple = readonly [number, number, number, number, number, number, number, number, number];
export type SixWords = readonly [number, number, number, number, number, number];
export type FourNameWords = readonly [number, number, number, number];

export interface GrkitNativeLook {
  readonly kind: 'native';
  readonly imageType: number;
  readonly levels: NineTuple;
  readonly tone: number;
  readonly intensity: number;
  readonly filter: number;
  readonly grainStrength: number;
  readonly grainSize: number;
  readonly solarization: number;
}

export interface GrkitEffectLook {
  readonly kind: 'effect';
  readonly code: number;
  readonly adjustments: NineTuple;
}

export type GrkitLook =
  | { readonly kind: 'kept' }
  | { readonly kind: 'off' }
  | GrkitEffectLook
  | GrkitNativeLook;

export interface GrkitGrain {
  readonly level: number; // 0..4
  readonly size: number; // 0..3
}

export interface GrkitGlow {
  readonly bloom: number; // 0..3
  readonly halation: number; // 0..3
  readonly halationColor: number | null; // 0..3 or null
}

export interface GrkitBorder {
  readonly style: number; // 0..3
  readonly color: number | null; // 0..1 or null
}

export interface GrkitWhiteBalance {
  readonly mode: number; // 0..17
  readonly shiftBa: number; // 0..28, 14 = NORMAL
  readonly shiftGm: number; // 0..28, 14 = NORMAL
  readonly kelvin: number; // 2500..10000 step 10
}

export interface GrkitExposure {
  readonly compensation: number | null; // -15..+15 thirds of a stop
  readonly isoLimit: number | null;
  readonly metering: GrkitMetering | null;
  readonly nd: GrkitNd | null;
}

export interface GrkitRecipe {
  readonly name: string;
  readonly family: GrkitFamily;
  readonly look: GrkitLook;
  readonly grain: GrkitGrain | null;
  readonly glow: GrkitGlow | null;
  readonly border: GrkitBorder | null;
  readonly whiteBalance: GrkitWhiteBalance | null;
  readonly corrections: readonly [number | null, number | null, number | null, number | null];
  readonly exposure: GrkitExposure;
  readonly enabled: boolean;
  readonly hidden: boolean;
  readonly number: number;
  readonly id: number;
}

export class GrkitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrkitError';
  }
}

export function checkGrkitName(name: string): void {
  if (name.length > GRKIT_RECIPE_NAME_CHARS) {
    throw new GrkitError(`Recipe name "${name}" exceeds ${GRKIT_RECIPE_NAME_CHARS} characters`);
  }
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new GrkitError(`Recipe name "${name}" must contain only printable ASCII`);
    }
  }
}

export function grkitEffectCode(effectId: string): number {
  let h = 0x811c9dc5;
  const bytes = new TextEncoder().encode(effectId);
  for (const byte of bytes) {
    h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  }
  return h & GRKIT_CODE_MASK;
}

export function grkitRecipeKey(index: number): number {
  const wordsTotal = GRKIT_RECIPE_WORDS * GRKIT_RECIPE_SLOTS;
  const namesTotal = GRKIT_RECIPE_NAME_WORDS * GRKIT_RECIPE_SLOTS;
  if (index < wordsTotal) {
    return GRKIT_RECIPE_KEY_BASE + (index % GRKIT_RECIPE_WORDS) * GRKIT_RECIPE_KEY_STRIDE + Math.floor(index / GRKIT_RECIPE_WORDS);
  }
  if (index < wordsTotal + namesTotal) {
    const nameIdx = index - wordsTotal;
    return GRKIT_RECIPE_NAME_KEY_BASE + (nameIdx % GRKIT_RECIPE_NAME_WORDS) * GRKIT_RECIPE_KEY_STRIDE + Math.floor(nameIdx / GRKIT_RECIPE_NAME_WORDS);
  }
  return GRKIT_RECIPE_IMPORTED_KEY + (index - wordsTotal - namesTotal);
}

function packBase9(digits: readonly number[]): number {
  let total = 0;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    total = total * 9 + digits[i];
  }
  return total;
}

function unpackBase9(word: number): NineTuple {
  const out: number[] = [];
  let rem = word;
  for (let i = 0; i < 9; i += 1) {
    out.push(rem % 9);
    rem = Math.floor(rem / 9);
  }
  return out as unknown as NineTuple;
}

export function encodeGrkitNameWords(name: string): FourNameWords {
  checkGrkitName(name);
  const words = [0, 0, 0, 0];
  for (let i = 0; i < name.length; i += 1) {
    const byte = name.charCodeAt(i) & 0x7f;
    words[Math.floor(i / 4)] |= byte << (7 * (i % 4));
  }
  return [words[0] >>> 0, words[1] >>> 0, words[2] >>> 0, words[3] >>> 0];
}

export function decodeGrkitNameWords(words: readonly number[]): string {
  const chars: string[] = [];
  for (let i = 0; i < GRKIT_RECIPE_NAME_CHARS; i += 1) {
    const w = words[Math.floor(i / 4)] ?? 0;
    const c = (w >>> (7 * (i % 4))) & 0x7f;
    if (c < 0x20 || c > 0x7e) break;
    chars.push(String.fromCharCode(c));
  }
  return chars.join('').trim();
}

function settingValues(recipe: GrkitRecipe): readonly (number | null)[] {
  const glow: readonly (number | null)[] = recipe.glow
    ? [recipe.glow.bloom, recipe.glow.halation, recipe.glow.halationColor]
    : [null, null, null];
  const border: readonly (number | null)[] = recipe.border
    ? [recipe.border.style, recipe.border.color]
    : [null, null];
  return [...glow, ...border];
}

function checkNativeLook(family: GrkitFamily, look: GrkitNativeLook): void {
  const spec = GRKIT_IMAGE_TYPES[look.imageType];
  if (!spec) {
    throw new GrkitError(`Unknown Image Control type ${look.imageType}`);
  }
  const monochrome = family === 'gr4Monochrome';
  if (spec.monochrome !== monochrome) {
    throw new GrkitError(`${spec.label} is not a type of ${family}`);
  }
  const params = family === 'gr3' ? spec.gr3Params : spec.gr4Params;
  if (!params) {
    throw new GrkitError(`${spec.label} is not available on ${family}`);
  }
  if (look.levels.length !== 9) {
    throw new GrkitError('NativeLook levels must have 9 entries');
  }

  const validValues = (key: string): Set<number> => {
    const pair = spec.overrides?.[key] ?? PARAMETER_LABELS[key];
    const out = new Set<number>();
    if (!pair) return out;
    const [first, labels] = pair;
    for (let i = 0; i < labels.length; i += 1) {
      if (labels[i]) out.add(first + i);
    }
    return out;
  };

  for (let i = 0; i < LEVEL_FIRMWARE_KEYS.length; i += 1) {
    const fwKey = LEVEL_FIRMWARE_KEYS[i];
    const val = look.levels[i];
    if (params.has(fwKey)) {
      if (!Number.isInteger(val) || val < 0 || val > 8) {
        throw new GrkitError(`${fwKey} has no value ${val}`);
      }
    } else if (val !== GRKIT_NEUTRAL_LEVEL) {
      throw new GrkitError(`${spec.label} has no ${fwKey}`);
    }
  }

  let toneKey: string | null = null;
  for (const key of params) {
    if (key.startsWith('ColorTone')) {
      toneKey = key;
      break;
    }
  }
  if (toneKey !== null) {
    if (!validValues(toneKey).has(look.tone)) {
      throw new GrkitError(`${toneKey} has no value ${look.tone}`);
    }
  } else if (look.tone !== 0) {
    throw new GrkitError(`${spec.label} has no tone`);
  }

  const extras: readonly [string, number][] = [
    ['HdrIntense', look.intensity],
    ['FilterEffectCustom', look.filter],
    ['SolarizationType', look.solarization],
  ];
  for (const [fwKey, val] of extras) {
    if (params.has(fwKey)) {
      if (!validValues(fwKey).has(val)) {
        throw new GrkitError(`${fwKey} has no value ${val}`);
      }
    } else if (val !== 0) {
      throw new GrkitError(`${spec.label} has no ${fwKey}`);
    }
  }

  if (look.grainStrength === 0) {
    if (look.grainSize !== 0) {
      throw new GrkitError('Grain Off has no size');
    }
  } else {
    if (!params.has('Particle') || look.grainStrength < 1 || look.grainStrength > 3) {
      throw new GrkitError(`${spec.label} has no native grain ${look.grainStrength}`);
    }
    if (params.has('ParticleSize')) {
      if (look.grainSize < 0 || look.grainSize > 2) {
        throw new GrkitError(`Native grain size ${look.grainSize} is out of range (0..2)`);
      }
    } else if (look.grainSize !== 0) {
      throw new GrkitError('GR III native grain has only one size (0)');
    }
  }
}

export function validateGrkitRecipe(recipe: GrkitRecipe): void {
  checkGrkitName(recipe.name);
  if (!Number.isInteger(recipe.id) || recipe.id < 0 || recipe.id > GRKIT_RECIPE_ID_MAX) {
    throw new GrkitError(`Recipe ID ${recipe.id} is out of range`);
  }
  if (!Number.isInteger(recipe.number) || recipe.number < 0 || recipe.number > GRKIT_NUMBER_MAX) {
    throw new GrkitError(`Recipe number ${recipe.number} is out of range`);
  }
  const monochrome = recipe.family === 'gr4Monochrome';

  if (recipe.look.kind === 'effect') {
    if (recipe.look.code < 1 || recipe.look.code > GRKIT_CODE_MASK) {
      throw new GrkitError(`Effect code ${recipe.look.code} is out of range`);
    }
    if (recipe.look.adjustments.length !== 9 || recipe.look.adjustments.some((v) => !Number.isInteger(v) || v < 0 || v > 8)) {
      throw new GrkitError('Fn adjustments must be 9 values in 0..8');
    }
  } else if (recipe.look.kind === 'native') {
    checkNativeLook(recipe.family, recipe.look);
  }

  if (recipe.grain !== null) {
    if (recipe.grain.level < 0 || recipe.grain.level >= GRKIT_GRAIN_LEVELS || recipe.grain.size < 0 || recipe.grain.size >= GRKIT_GRAIN_SIZES) {
      throw new GrkitError('GRKit grain is out of range');
    }
  }

  const values = settingValues(recipe);
  for (let i = 0; i < MODULE_SETTINGS.length; i += 1) {
    const spec = MODULE_SETTINGS[i];
    const val = values[i];
    if (val === null) continue;
    if (!Number.isInteger(val) || val < 0 || val >= spec.values) {
      throw new GrkitError(`${spec.name}=${val} is out of range`);
    }
    if (spec.colorOnly && monochrome) {
      throw new GrkitError(`GR IV Monochrome has no ${spec.name}`);
    }
    if (spec.withPrevious && (values[i - 1] === null || values[i - 1] === 0)) {
      throw new GrkitError(`A recipe holds ${spec.name} only while ${MODULE_SETTINGS[i - 1].name} is on`);
    }
  }

  if (recipe.whiteBalance !== null) {
    if (monochrome) {
      throw new GrkitError('GR IV Monochrome has no white balance');
    }
    const wb = recipe.whiteBalance;
    const modeSpec = GRKIT_WB_MODES[wb.mode];
    if (!modeSpec) {
      throw new GrkitError(`Unknown white balance mode ${wb.mode}`);
    }
    const label = recipe.family === 'gr3' ? modeSpec.gr3Label : modeSpec.gr4Label;
    if (label === null) {
      throw new GrkitError(`Camera family ${recipe.family} has no white balance mode ${wb.mode}`);
    }
    if (wb.shiftBa < 0 || wb.shiftBa >= GRKIT_SHIFT_COUNT || wb.shiftGm < 0 || wb.shiftGm >= GRKIT_SHIFT_COUNT) {
      throw new GrkitError(`White balance shift (${wb.shiftBa}, ${wb.shiftGm}) is out of range (0..28)`);
    }
    if (
      wb.kelvin < GRKIT_TEMPERATURE_MIN ||
      wb.kelvin > GRKIT_TEMPERATURE_MAX ||
      (wb.kelvin - GRKIT_TEMPERATURE_MIN) % GRKIT_TEMPERATURE_STEP !== 0
    ) {
      throw new GrkitError(`Color temperature ${wb.kelvin}K is out of range (${GRKIT_TEMPERATURE_MIN}..${GRKIT_TEMPERATURE_MAX} step ${GRKIT_TEMPERATURE_STEP})`);
    }
  }

  for (let i = 0; i < 4; i += 1) {
    const val = recipe.corrections[i];
    if (val !== null && (!Number.isInteger(val) || val < 0 || val >= CORRECTION_LIMITS[i])) {
      throw new GrkitError(`Correction ${i} has no value ${val}`);
    }
  }

  const exp = recipe.exposure;
  if (exp.compensation !== null && Math.abs(exp.compensation) > GRKIT_EXPOSURE_THIRDS_MAX) {
    throw new GrkitError(`Exposure compensation ${exp.compensation}/3 is out of range`);
  }
  if (exp.isoLimit !== null && (!GRKIT_ISO_STEPS.includes(exp.isoLimit as (typeof GRKIT_ISO_STEPS)[number]) || exp.isoLimit > ISO_MAX[recipe.family])) {
    throw new GrkitError(`Camera family ${recipe.family} has no ISO limit ${exp.isoLimit}`);
  }
  if (exp.metering !== null && !METERING_VALUES.includes(exp.metering)) {
    throw new GrkitError(`Unknown metering "${exp.metering}"`);
  }
  if (exp.nd !== null && !ND_VALUES.includes(exp.nd)) {
    throw new GrkitError(`Unknown ND filter "${exp.nd}"`);
  }
}

function exposureToBits(exp: GrkitExposure): number {
  const comp = exp.compensation === null ? 0 : 2 * exp.compensation + GRKIT_EV_ZERO;
  const iso = exp.isoLimit === null ? 0 : GRKIT_ISO_STEPS.indexOf(exp.isoLimit as (typeof GRKIT_ISO_STEPS)[number]) + 1;
  const metering = exp.metering === null ? 0 : METERING_VALUES.indexOf(exp.metering) + 1;
  const nd = exp.nd === null ? 0 : ND_VALUES.indexOf(exp.nd) + 1;
  return ((comp << GRKIT_EV_SHIFT) | (iso << GRKIT_ISO_SHIFT) | (metering << GRKIT_METERING_SHIFT) | (nd << GRKIT_ND_SHIFT)) >>> 0;
}

function exposureFromBits(word: number): GrkitExposure {
  const compRaw = (word >>> GRKIT_EV_SHIFT) & GRKIT_EV_MASK;
  const isoRaw = (word >>> GRKIT_ISO_SHIFT) & GRKIT_ISO_MASK;
  const metRaw = (word >>> GRKIT_METERING_SHIFT) & GRKIT_METERING_MASK;
  const ndRaw = (word >>> GRKIT_ND_SHIFT) & GRKIT_ND_MASK;

  if (compRaw !== 0 && (compRaw - GRKIT_EV_ZERO) % 2 !== 0) {
    throw new GrkitError('Exposure compensation must be in thirds of a stop');
  }
  const compensation = compRaw === 0 ? null : (compRaw - GRKIT_EV_ZERO) / 2;

  let isoLimit: number | null = null;
  if (isoRaw !== 0) {
    if (isoRaw > GRKIT_ISO_STEPS.length) {
      throw new GrkitError(`Unknown ISO limit index ${isoRaw}`);
    }
    isoLimit = GRKIT_ISO_STEPS[isoRaw - 1];
  }

  let metering: GrkitMetering | null = null;
  if (metRaw !== 0) {
    if (metRaw > METERING_VALUES.length) {
      throw new GrkitError(`Unknown metering ${metRaw}`);
    }
    metering = METERING_VALUES[metRaw - 1];
  }

  const nd: GrkitNd | null = ndRaw === 0 ? null : ND_VALUES[Math.min(ndRaw - 1, ND_VALUES.length - 1)];
  return { compensation, isoLimit, metering, nd };
}

export function packGrkitWords(recipe: GrkitRecipe): SixWords {
  validateGrkitRecipe(recipe);
  const w = [
    (GRKIT_USED | (recipe.number << GRKIT_NUMBER_SHIFT) | (recipe.hidden ? GRKIT_HIDDEN : 0)) >>> 0,
    0,
    0,
    0,
    0,
    0,
  ];

  if (recipe.look.kind === 'kept') {
    w[0] = (w[0] | GRKIT_LOOK_KEPT) >>> 0;
  } else if (recipe.look.kind === 'off') {
    w[0] = (w[0] | GRKIT_LOOK_OFF) >>> 0;
  } else if (recipe.look.kind === 'effect') {
    w[0] = (w[0] | GRKIT_LOOK_EFFECT | (recipe.look.code << GRKIT_CODE_SHIFT)) >>> 0;
    w[GRKIT_FN_WORD] = packBase9(recipe.look.adjustments);
  } else {
    w[0] = (w[0] | GRKIT_LOOK_OFF) >>> 0;
    w[GRKIT_FN_WORD] = packBase9(recipe.look.levels.map((v) => (v + 5) % 9));
    w[GRKIT_NATIVE_WORD] = (
      ((recipe.look.imageType + 1) << GRKIT_TYPE_SHIFT) |
      (recipe.look.tone << GRKIT_TONE_SHIFT) |
      (recipe.look.intensity << GRKIT_INTENSITY_SHIFT) |
      (recipe.look.filter << GRKIT_FILTER_SHIFT)
    ) >>> 0;
    w[GRKIT_EXTRA_WORD] = (
      (recipe.look.grainStrength << GRKIT_NATIVE_GRAIN_SHIFT) |
      (recipe.look.grainSize << GRKIT_NATIVE_GRAIN_SIZE_SHIFT) |
      (recipe.look.solarization << GRKIT_SOLARIZATION_SHIFT)
    ) >>> 0;
  }

  if (recipe.grain !== null) {
    w[0] = (
      w[0] |
      GRKIT_GRAIN_HELD |
      (recipe.grain.level << GRKIT_GRAIN_LEVEL_SHIFT) |
      (recipe.grain.size << GRKIT_GRAIN_SIZE_SHIFT)
    ) >>> 0;
  }

  if (recipe.whiteBalance !== null) {
    const wb = recipe.whiteBalance;
    w[GRKIT_NATIVE_WORD] = (
      w[GRKIT_NATIVE_WORD] |
      ((wb.mode + 1) << GRKIT_MODE_SHIFT) |
      (wb.shiftBa << GRKIT_BA_SHIFT) |
      (wb.shiftGm << GRKIT_GM_SHIFT)
    ) >>> 0;
    w[GRKIT_EXTRA_WORD] = (w[GRKIT_EXTRA_WORD] | ((wb.kelvin - GRKIT_TEMPERATURE_MIN) / GRKIT_TEMPERATURE_STEP)) >>> 0;
  }

  for (let i = 0; i < 4; i += 1) {
    const val = recipe.corrections[i];
    if (val !== null) {
      w[GRKIT_EXTRA_WORD] = (w[GRKIT_EXTRA_WORD] | ((val + 1) << (GRKIT_CORRECTION_SHIFT + GRKIT_CORRECTION_BITS * i))) >>> 0;
    }
  }

  w[GRKIT_MODULE_WORD] = (w[GRKIT_MODULE_WORD] | exposureToBits(recipe.exposure) | (recipe.enabled ? 0 : GRKIT_OFF)) >>> 0;

  const vals = settingValues(recipe);
  for (let i = 0; i < MODULE_SETTINGS.length; i += 1) {
    const val = vals[i];
    if (val !== null) {
      const spec = MODULE_SETTINGS[i];
      w[spec.word] = (w[spec.word] | ((1 | (val << 1)) << spec.shift)) >>> 0;
    }
  }

  for (const word of w) {
    if (word < 0 || word >= GRKIT_WORD_LIMIT) {
      throw new GrkitError(`Packed word ${word} exceeds 29-bit limit`);
    }
  }
  return [w[0], w[1], w[2], w[3], w[4], w[5]];
}

export function unpackGrkitWords(name: string, family: GrkitFamily, words: readonly number[], recipeId = 0): GrkitRecipe {
  if (words.length !== GRKIT_RECIPE_WORDS) {
    throw new GrkitError(`Expected ${GRKIT_RECIPE_WORDS} words, got ${words.length}`);
  }
  if ((words[0] & GRKIT_USED) === 0 || words.some((word) => word < 0 || word >= GRKIT_WORD_LIMIT)) {
    throw new GrkitError('Not the words of a recipe');
  }

  const lookKind = words[0] & GRKIT_LOOK_MASK;
  const imageType = (words[GRKIT_NATIVE_WORD] >>> GRKIT_TYPE_SHIFT) & GRKIT_TYPE_MASK;
  let look: GrkitLook;
  if (lookKind === GRKIT_LOOK_EFFECT) {
    look = {
      kind: 'effect',
      code: (words[0] >>> GRKIT_CODE_SHIFT) & GRKIT_CODE_MASK,
      adjustments: unpackBase9(words[GRKIT_FN_WORD]),
    };
  } else if (lookKind === GRKIT_LOOK_OFF && imageType !== 0) {
    const rawLevels = unpackBase9(words[GRKIT_FN_WORD]).map((d) => (d + 4) % 9) as unknown as NineTuple;
    look = {
      kind: 'native',
      imageType: imageType - 1,
      levels: rawLevels,
      tone: (words[GRKIT_NATIVE_WORD] >>> GRKIT_TONE_SHIFT) & GRKIT_TONE_MASK,
      intensity: (words[GRKIT_NATIVE_WORD] >>> GRKIT_INTENSITY_SHIFT) & GRKIT_INTENSITY_MASK,
      filter: (words[GRKIT_NATIVE_WORD] >>> GRKIT_FILTER_SHIFT) & GRKIT_FILTER_MASK,
      grainStrength: (words[GRKIT_EXTRA_WORD] >>> GRKIT_NATIVE_GRAIN_SHIFT) & GRKIT_NATIVE_GRAIN_MASK,
      grainSize: (words[GRKIT_EXTRA_WORD] >>> GRKIT_NATIVE_GRAIN_SIZE_SHIFT) & GRKIT_NATIVE_GRAIN_SIZE_MASK,
      solarization: (words[GRKIT_EXTRA_WORD] >>> GRKIT_SOLARIZATION_SHIFT) & GRKIT_SOLARIZATION_MASK,
    };
  } else if (lookKind === GRKIT_LOOK_OFF) {
    look = { kind: 'off' };
  } else if (lookKind === GRKIT_LOOK_KEPT) {
    look = { kind: 'kept' };
  } else {
    throw new GrkitError(`Unknown look kind ${lookKind}`);
  }

  const grain: GrkitGrain | null = (words[0] & GRKIT_GRAIN_HELD) !== 0
    ? {
        level: (words[0] >>> GRKIT_GRAIN_LEVEL_SHIFT) & GRKIT_GRAIN_LEVEL_MASK,
        size: (words[0] >>> GRKIT_GRAIN_SIZE_SHIFT) & GRKIT_GRAIN_SIZE_MASK,
      }
    : null;

  const mode = (words[GRKIT_NATIVE_WORD] >>> GRKIT_MODE_SHIFT) & GRKIT_MODE_MASK;
  const whiteBalance: GrkitWhiteBalance | null = mode !== 0
    ? {
        mode: mode - 1,
        shiftBa: (words[GRKIT_NATIVE_WORD] >>> GRKIT_BA_SHIFT) & GRKIT_SHIFT_MASK,
        shiftGm: (words[GRKIT_NATIVE_WORD] >>> GRKIT_GM_SHIFT) & GRKIT_SHIFT_MASK,
        kelvin: GRKIT_TEMPERATURE_MIN + (words[GRKIT_EXTRA_WORD] & GRKIT_TEMPERATURE_MASK) * GRKIT_TEMPERATURE_STEP,
      }
    : null;

  const corrList: (number | null)[] = [];
  for (let i = 0; i < 4; i += 1) {
    const raw = (words[GRKIT_EXTRA_WORD] >>> (GRKIT_CORRECTION_SHIFT + GRKIT_CORRECTION_BITS * i)) & GRKIT_CORRECTION_MASK;
    corrList.push(raw !== 0 ? raw - 1 : null);
  }

  const modVals: (number | null)[] = MODULE_SETTINGS.map((spec) => {
    const bits = words[spec.word] >>> spec.shift;
    return (bits & 1) !== 0 ? (bits >>> 1) & spec.mask : null;
  });

  const [bloom, halation, halationColor, borderStyle, borderColor] = modVals;
  let glow: GrkitGlow | null = null;
  if (bloom !== null || halation !== null || halationColor !== null) {
    if (bloom === null || halation === null) {
      throw new GrkitError('A recipe holds Bloom and Halation together');
    }
    glow = { bloom, halation, halationColor };
  }

  let border: GrkitBorder | null = null;
  if (borderStyle !== null || borderColor !== null) {
    if (borderStyle === null) {
      throw new GrkitError('A recipe holds a border color only with a border');
    }
    border = { style: borderStyle, color: borderColor };
  }

  const recipe: GrkitRecipe = {
    name,
    family,
    look,
    grain,
    glow,
    border,
    whiteBalance,
    corrections: [corrList[0], corrList[1], corrList[2], corrList[3]],
    exposure: exposureFromBits(words[GRKIT_MODULE_WORD]),
    enabled: (words[GRKIT_MODULE_WORD] & GRKIT_OFF) === 0,
    hidden: (words[0] & GRKIT_HIDDEN) !== 0,
    number: (words[0] >>> GRKIT_NUMBER_SHIFT) & GRKIT_NUMBER_MAX,
    id: recipeId >= 0 && recipeId <= GRKIT_RECIPE_ID_MAX ? recipeId : 0,
  };

  validateGrkitRecipe(recipe);
  const repacked = packGrkitWords(recipe);
  for (let i = 0; i < GRKIT_RECIPE_WORDS; i += 1) {
    if (repacked[i] !== words[i]) {
      throw new GrkitError(`The words of "${name}" hold bits that no field has`);
    }
  }
  return recipe;
}

function parseKv(text: string): Map<number, number> {
  const tokens = text.trim().length === 0 ? [] : text.trim().split(/\s+/);
  const map = new Map<number, number>();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (!/^\d+$/.test(tokens[i]) || !/^\d+$/.test(tokens[i + 1])) continue;
    const key = Number(tokens[i]);
    const val = Number(tokens[i + 1]);
    if (Number.isSafeInteger(key) && Number.isSafeInteger(val) && key >= 0 && val >= 0) {
      map.set(key, val);
    }
  }
  return map;
}

interface RawRecord {
  readonly words: number[];
  readonly nameWords: number[];
  readonly id: number;
}

function extractRawRecords(values: Map<number, number>): RawRecord[] {
  const namesOffset = GRKIT_RECIPE_WORDS * GRKIT_RECIPE_SLOTS;
  const records: RawRecord[] = [];
  for (let slot = 0; slot < GRKIT_RECIPE_SLOTS; slot += 1) {
    const words: number[] = [];
    for (let k = 0; k < GRKIT_RECIPE_WORDS; k += 1) {
      words.push(values.get(grkitRecipeKey(slot * GRKIT_RECIPE_WORDS + k)) ?? 0);
    }
    if ((words[0] & GRKIT_USED) === 0 || words[0] >= GRKIT_WORD_LIMIT) {
      break;
    }
    const nameWords: number[] = [];
    for (let k = 0; k < GRKIT_RECIPE_NAME_WORDS; k += 1) {
      nameWords.push(values.get(grkitRecipeKey(namesOffset + slot * GRKIT_RECIPE_NAME_WORDS + k)) ?? 0);
    }
    const id = values.get(GRKIT_RECIPE_ID_KEY_BASE + slot) ?? 0;
    records.push({ words, nameWords, id });
  }
  return records;
}

export function formatGrkitRecipesTxt(
  recipes: readonly GrkitRecipe[],
  family: GrkitFamily = 'gr4',
  previous = '',
): string {
  if (recipes.length > GRKIT_RECIPE_SLOTS) {
    throw new GrkitError(`A library holds at most ${GRKIT_RECIPE_SLOTS} recipes, got ${recipes.length}`);
  }
  const enabledCount = recipes.filter((r) => r.enabled).length;
  if (enabledCount > GRKIT_RECIPE_ON_MAX) {
    throw new GrkitError(`At most ${GRKIT_RECIPE_ON_MAX} recipes may be enabled, got ${enabledCount}`);
  }

  const prevValues = parseKv(previous);
  const prevImported = prevValues.get(GRKIT_RECIPE_IMPORTED_KEY) ?? 0;

  const kept: RawRecord[] = [];
  for (const raw of extractRawRecords(prevValues)) {
    try {
      unpackGrkitWords(decodeGrkitNameWords(raw.nameWords), family, raw.words, raw.id);
    } catch {
      kept.push({ words: [...raw.words], nameWords: [...raw.nameWords], id: raw.id });
    }
  }

  if (recipes.length + kept.length > GRKIT_RECIPE_SLOTS) {
    throw new GrkitError(`Card holds ${kept.length} foreign recipes; at most ${GRKIT_RECIPE_SLOTS - kept.length} more fit`);
  }

  const takenIds = new Set<number>();
  const uniqueId = (rid: number): number => {
    if (rid >= 1 && rid <= GRKIT_RECIPE_ID_MAX && !takenIds.has(rid)) {
      takenIds.add(rid);
      return rid;
    }
    return 0;
  };

  const records: RawRecord[] = [];
  for (const r of recipes) {
    records.push({
      words: [...packGrkitWords(r)],
      nameWords: [...encodeGrkitNameWords(r.name)],
      id: uniqueId(r.id),
    });
  }

  let onCount = records.filter((rec) => (rec.words[GRKIT_MODULE_WORD] & GRKIT_OFF) === 0).length;
  for (const rec of kept) {
    if ((rec.words[GRKIT_MODULE_WORD] & GRKIT_OFF) === 0) {
      if (onCount < GRKIT_RECIPE_ON_MAX) {
        onCount += 1;
      } else {
        rec.words[GRKIT_MODULE_WORD] = (rec.words[GRKIT_MODULE_WORD] | GRKIT_OFF) >>> 0;
      }
    }
    records.push({ words: rec.words, nameWords: rec.nameWords, id: uniqueId(rec.id) });
  }

  const onRecords = records.filter((rec) => (rec.words[GRKIT_MODULE_WORD] & GRKIT_OFF) === 0);
  const offRecords = records.filter((rec) => (rec.words[GRKIT_MODULE_WORD] & GRKIT_OFF) !== 0);
  const ordered = [...onRecords, ...offRecords];

  const chunks: string[] = [];
  const put = (key: number, val: number) => {
    if (val !== 0) {
      chunks.push(`${key}\r\n${val}\r\n`);
    }
  };

  const namesOffset = GRKIT_RECIPE_WORDS * GRKIT_RECIPE_SLOTS;
  for (let slot = 0; slot < ordered.length; slot += 1) {
    const rec = ordered[slot];
    for (let k = 0; k < GRKIT_RECIPE_WORDS; k += 1) {
      put(grkitRecipeKey(slot * GRKIT_RECIPE_WORDS + k), rec.words[k]);
    }
    for (let k = 0; k < GRKIT_RECIPE_NAME_WORDS; k += 1) {
      put(grkitRecipeKey(namesOffset + slot * GRKIT_RECIPE_NAME_WORDS + k), rec.nameWords[k]);
    }
    put(GRKIT_RECIPE_ID_KEY_BASE + slot, rec.id);
  }
  put(GRKIT_RECIPE_IMPORTED_KEY, prevImported);

  const output = chunks.join('');
  const byteLength = new TextEncoder().encode(output).length;
  if (byteLength > GRKIT_STATE_MAX_BYTES) {
    throw new GrkitError(`RECIPES.TXT is ${byteLength} bytes, exceeding GRKit limit of ${GRKIT_STATE_MAX_BYTES} bytes`);
  }
  return output;
}

export interface ParsedGrkitFile {
  readonly recipes: readonly GrkitRecipe[];
  readonly invalidSlots: readonly { readonly slot: number; readonly error: string }[];
  readonly importedHash: number;
  readonly rawSlotCount: number;
  readonly enabledAfterDisabled: boolean;
  readonly duplicateIds: readonly number[];
}

export function parseGrkitRecipesTxt(text: string, family: GrkitFamily = 'gr4'): ParsedGrkitFile {
  const values = parseKv(text);
  const rawRecords = extractRawRecords(values);
  const recipes: GrkitRecipe[] = [];
  const invalidSlots: { readonly slot: number; readonly error: string }[] = [];
  let seenOff = false;
  let enabledAfterDisabled = false;
  const seenIds = new Set<number>();
  const duplicateIds: number[] = [];

  for (let slot = 0; slot < rawRecords.length; slot += 1) {
    const raw = rawRecords[slot];
    const isOn = (raw.words[GRKIT_MODULE_WORD] & GRKIT_OFF) === 0;
    if (!isOn) {
      seenOff = true;
    } else if (seenOff) {
      enabledAfterDisabled = true;
    }
    if (raw.id !== 0) {
      if (seenIds.has(raw.id) && !duplicateIds.includes(raw.id)) {
        duplicateIds.push(raw.id);
      }
      seenIds.add(raw.id);
    }
    const name = decodeGrkitNameWords(raw.nameWords);
    try {
      recipes.push(unpackGrkitWords(name, family, raw.words, raw.id));
    } catch (error) {
      invalidSlots.push({
        slot,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    recipes,
    invalidSlots,
    importedHash: values.get(GRKIT_RECIPE_IMPORTED_KEY) ?? 0,
    rawSlotCount: rawRecords.length,
    enabledAfterDisabled,
    duplicateIds,
  };
}

function fitAsciiName(raw: string, warnings: string[], ctx: string): string {
  const cleaned = [...raw].filter((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 0x20 && c <= 0x7e;
  }).join('').trim();
  if (cleaned !== raw.trim()) {
    warnings.push(`${ctx}non-ASCII characters stripped from name "${raw}" -> "${cleaned}"`);
  }
  if (cleaned.length > GRKIT_RECIPE_NAME_CHARS) {
    const truncated = cleaned.slice(0, GRKIT_RECIPE_NAME_CHARS).trimEnd();
    warnings.push(`${ctx}name "${cleaned}" truncated to GRKit 16-char limit ("${truncated}")`);
    return truncated || 'Recipe';
  }
  return cleaned || 'Recipe';
}

function mapFujiEffectToRicoh(effect: string): string {
  switch (effect) {
    case 'Velvia/Vivid':
      return 'Vivid';
    case 'Classic Chrome':
      return 'Positive Film';
    case 'Classic Neg.':
    case 'Nostalgic Neg.':
    case 'PRO Neg. Hi':
    case 'PRO Neg. Std':
      return 'Negative Film';
    case 'ETERNA/Cinema':
      return 'Cinema (Green)';
    case 'ETERNA Bleach Bypass':
      return 'Bleach Bypass';
    case 'ACROS':
      return 'Hard Monotone';
    case 'Monochrome':
    case 'Sepia':
      return 'Monotone';
    default:
      return 'Standard';
  }
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function recipeV1ToGrkit(
  recipe: RecipeV1,
  family: 'gr4' | 'gr3' = 'gr4',
  options: { readonly enabled?: boolean; readonly recipeId?: number } = {},
): { readonly grkit: GrkitRecipe; readonly warnings: readonly string[] } {
  const warnings: string[] = [];
  const ctx = `${recipe.name}: `;
  const cam = CAMERAS[recipe.camera];

  let effectName = recipe.look.effect;
  let shiftA = recipe.wb.shift.a;
  let shiftG = recipe.wb.shift.g;

  if (cam.brand === 'fujifilm') {
    effectName = mapFujiEffectToRicoh(recipe.look.effect);
    // Project Fuji R/B into Ricoh A/B, G/M via inverse 45-deg scaling
    const scale = 9 / (14 * Math.SQRT2);
    shiftA = clampInt((recipe.wb.shift.a - recipe.wb.shift.g) / (2 * scale), -14, 14);
    shiftG = clampInt((recipe.wb.shift.a + recipe.wb.shift.g) / (2 * scale), -14, 14);
    warnings.push(
      `"${recipe.name}" targets ${cam.label}; exported with Ricoh-compatible mapping (${effectName}, A/B ${shiftA >= 0 ? `+${shiftA}` : shiftA}, G/M ${shiftG >= 0 ? `+${shiftG}` : shiftG}).`,
    );
  }

  let spec = IMAGE_TYPE_BY_COLORFUL.get(effectName);
  if (!spec || (family === 'gr3' ? spec.gr3Params : spec.gr4Params) === null) {
    warnings.push(`${ctx}Image Control "${effectName}" is unavailable on ${family.toUpperCase()}; mapped to Positive Film.`);
    spec = IMAGE_TYPE_BY_COLORFUL.get('Positive Film')!;
  }
  const params = (family === 'gr3' ? spec.gr3Params : spec.gr4Params)!;

  const rawSliders = [
    clampInt(recipe.look.saturation, -4, 4),
    clampInt(recipe.look.hue, -4, 4),
    clampInt(recipe.look.highLowKey, -4, 4),
    clampInt(recipe.look.contrast, -4, 4),
    clampInt(recipe.look.contrastHighlight, -4, 4),
    clampInt(recipe.look.contrastShadow, -4, 4),
    clampInt(recipe.look.sharpness, -4, 4),
    clampInt(recipe.look.shading, -4, 4),
    clampInt(recipe.look.clarity, -4, 4),
  ];

  const levels = rawSliders.map((delta, idx) => {
    const fwKey = LEVEL_FIRMWARE_KEYS[idx];
    if (params.has(fwKey)) {
      return delta + GRKIT_NEUTRAL_LEVEL;
    }
    if (delta !== 0) {
      warnings.push(`${ctx}${fwKey}=${delta} is not supported by ${spec!.colorfulName ?? spec!.label}; reset to 0.`);
    }
    return GRKIT_NEUTRAL_LEVEL;
  }) as unknown as NineTuple;

  let toneKey: string | null = null;
  for (const key of params) {
    if (key.startsWith('ColorTone')) {
      toneKey = key;
      break;
    }
  }
  let tone = 0;
  if (toneKey === 'ColorToneBleechBypass') tone = 1;
  else if (toneKey === 'ColorToneRetro') tone = GRKIT_NEUTRAL_LEVEL;

  if (recipe.look.toning !== 'Off') {
    const lower = recipe.look.toning.toLowerCase();
    if (toneKey === 'ColorToneMonotone') {
      const monoMap: Record<string, number> = { sepia: 1, warm: 1, cool: 4, green: 3, magenta: 5 };
      if (lower in monoMap) tone = monoMap[lower];
    } else if (toneKey === 'ColorToneBleechBypass') {
      if (lower === 'cool') tone = 2;
      else if (lower === 'warm' || lower === 'sepia') tone = 3;
    } else if (toneKey === 'ColorToneHdrIntense') {
      if (lower === 'sepia') tone = 2;
    } else if (toneKey === 'ColorToneCrossProcess') {
      if (lower === 'magenta') tone = 1;
    } else if (toneKey === null) {
      warnings.push(`${ctx}toning "${recipe.look.toning}" is not supported by ${spec.colorfulName ?? spec.label}; ignored.`);
    }
  }

  const intensity = params.has('HdrIntense') ? 1 : 0;
  let filter = 0;
  if (recipe.look.filterEffect !== 'Off') {
    if (params.has('FilterEffectCustom')) {
      const filterMap: Record<string, number> = { Yellow: 1, Orange: 2, Red: 3, Green: 4 };
      filter = filterMap[recipe.look.filterEffect] ?? 0;
    } else {
      warnings.push(`${ctx}filter effect "${recipe.look.filterEffect}" is not supported by ${spec.colorfulName ?? spec.label}; ignored.`);
    }
  }

  let grainStrength = 0;
  let grainSize = 0;
  if (recipe.look.grain !== 'Off') {
    if (params.has('Particle')) {
      if (recipe.look.grain.startsWith('Strong')) grainStrength = 3;
      else if (recipe.look.grain === 'Medium') grainStrength = 2;
      else grainStrength = 1;

      if (params.has('ParticleSize')) {
        if (recipe.look.grain.includes('Large')) grainSize = 2;
        else if (recipe.look.grain === 'Medium') grainSize = 1;
        else grainSize = 0;
      }
    } else {
      warnings.push(`${ctx}native grain is not supported by ${spec.colorfulName ?? spec.label}; ignored.`);
    }
  }

  const look: GrkitNativeLook = {
    kind: 'native',
    imageType: spec.index,
    levels,
    tone,
    intensity,
    filter,
    grainStrength,
    grainSize,
    solarization: 0,
  };

  let wbModeIdx = WB_INDEX_BY_NAME.get(recipe.wb.mode) ?? 0;
  const wbModeSpec = GRKIT_WB_MODES[wbModeIdx];
  if ((family === 'gr3' ? wbModeSpec.gr3Label : wbModeSpec.gr4Label) === null) {
    warnings.push(`${ctx}WB mode "${recipe.wb.mode}" is not available on ${family.toUpperCase()}; mapped to Auto.`);
    wbModeIdx = 0;
  }

  const rawKelvin = recipe.wb.kelvin ?? 5500;
  const clampedKelvin = Math.max(
    GRKIT_TEMPERATURE_MIN,
    Math.min(GRKIT_TEMPERATURE_MAX, Math.round(rawKelvin / GRKIT_TEMPERATURE_STEP) * GRKIT_TEMPERATURE_STEP),
  );

  const whiteBalance: GrkitWhiteBalance = {
    mode: wbModeIdx,
    shiftBa: clampInt(shiftA, -14, 14) + GRKIT_NEUTRAL_SHIFT,
    shiftGm: clampInt(shiftG, -14, 14) + GRKIT_NEUTRAL_SHIFT,
    kelvin: clampedKelvin,
  };

  const exposureThirds = recipe.look.exposureBias !== 0
    ? clampInt(recipe.look.exposureBias * 3, -GRKIT_EXPOSURE_THIRDS_MAX, GRKIT_EXPOSURE_THIRDS_MAX)
    : null;

  const grkit: GrkitRecipe = {
    name: fitAsciiName(recipe.name, warnings, ctx),
    family,
    look,
    grain: { level: 0, size: 0 },
    glow: { bloom: 0, halation: 0, halationColor: 0 },
    border: null,
    whiteBalance,
    corrections: [null, null, null, null],
    exposure: {
      compensation: exposureThirds,
      isoLimit: null,
      metering: null,
      nd: null,
    },
    enabled: options.enabled ?? true,
    hidden: false,
    number: 0,
    id: options.recipeId ?? 0,
  };

  validateGrkitRecipe(grkit);
  return { grkit, warnings };
}

export interface GrkitEncodeResult {
  readonly content: string;
  readonly exportedCount: number;
  readonly byteLength: number;
  readonly warnings: readonly string[];
  readonly grkitRecipes: readonly GrkitRecipe[];
}

export function encodeGrkitRecipesTxt(
  recipes: readonly RecipeV1[],
  family: 'gr4' | 'gr3' = 'gr4',
): GrkitEncodeResult {
  if (recipes.length > GRKIT_RECIPE_SLOTS) {
    throw new GrkitError(`GRKit supports at most ${GRKIT_RECIPE_SLOTS} recipes, got ${recipes.length}`);
  }
  const warnings: string[] = [];
  const grkitRecipes: GrkitRecipe[] = [];

  for (let i = 0; i < recipes.length; i += 1) {
    const enabled = i < GRKIT_RECIPE_ON_MAX;
    const converted = recipeV1ToGrkit(recipes[i], family, { enabled });
    grkitRecipes.push(converted.grkit);
    warnings.push(...converted.warnings);
  }

  if (grkitRecipes.length > GRKIT_RECIPE_ON_MAX) {
    warnings.push(
      `Pack has ${grkitRecipes.length} recipes (camera enables at most ${GRKIT_RECIPE_ON_MAX}); remaining ${grkitRecipes.length - GRKIT_RECIPE_ON_MAX} marked disabled.`,
    );
  }

  const content = formatGrkitRecipesTxt(grkitRecipes, family);
  const byteLength = new TextEncoder().encode(content).length;
  return {
    content,
    exportedCount: grkitRecipes.length,
    byteLength,
    warnings,
    grkitRecipes,
  };
}

export function grkitRecipeToRecipeV1(grkit: GrkitRecipe, idPrefix = 'grkit'): RecipeV1 {
  const camera: CameraId = grkit.family === 'gr3' ? 'ricoh-gr3' : 'ricoh-gr4';
  const cam = CAMERAS[camera];

  let effect = 'Standard';
  let saturation = 0;
  let hue = 0;
  let highLowKey = 0;
  let contrast = 0;
  let contrastHighlight = 0;
  let contrastShadow = 0;
  let sharpness = 0;
  let shading = 0;
  let clarity = 0;
  let grain: RecipeV1['look']['grain'] = 'Off';
  let toning: RecipeV1['look']['toning'] = 'Off';
  let filterEffect: RecipeV1['look']['filterEffect'] = 'Off';

  if (grkit.look.kind === 'native') {
    const spec = GRKIT_IMAGE_TYPES[grkit.look.imageType];
    const candidate = spec?.colorfulName ?? 'Standard';
    effect = cam.effects.includes(candidate) ? candidate : 'Standard';
    const [sat, h, key, con, cHi, cSh, sh, shad, cl] = grkit.look.levels.map((v) => v - GRKIT_NEUTRAL_LEVEL);
    saturation = sat;
    hue = h;
    highLowKey = key;
    contrast = con;
    contrastHighlight = cHi;
    contrastShadow = cSh;
    sharpness = sh;
    shading = shad;
    clarity = cl;

    if (grkit.look.grainStrength > 0 && cam.supportsGrain) {
      grain = grkit.look.grainStrength >= 3 ? 'Strong' : grkit.look.grainStrength === 2 ? 'Medium' : 'Weak';
    }
    if (grkit.look.imageType >= 2 && grkit.look.imageType <= 5) {
      const monoTones: readonly RecipeV1['look']['toning'][] = ['Off', 'Sepia', 'Warm', 'Green', 'Cool', 'Magenta'];
      toning = monoTones[grkit.look.tone] ?? 'Off';
      const monoFilters: readonly RecipeV1['look']['filterEffect'][] = ['Off', 'Yellow', 'Orange', 'Red', 'Green'];
      filterEffect = monoFilters[grkit.look.filter] ?? 'Off';
    }
  }

  let wbMode = 'Auto';
  let kelvin: number | null = null;
  let shiftA = 0;
  let shiftG = 0;
  if (grkit.whiteBalance !== null) {
    const modeSpec = GRKIT_WB_MODES[grkit.whiteBalance.mode];
    const mapped = modeSpec?.colorfulName ?? 'Auto';
    wbMode = cam.wbModes.includes(mapped) ? mapped : 'Auto';
    if (wbMode === 'Color Temp') {
      kelvin = grkit.whiteBalance.kelvin;
    }
    shiftA = grkit.whiteBalance.shiftBa - GRKIT_NEUTRAL_SHIFT;
    shiftG = grkit.whiteBalance.shiftGm - GRKIT_NEUTRAL_SHIFT;
  }

  const exposureBias = grkit.exposure.compensation !== null
    ? Number((grkit.exposure.compensation / 3).toFixed(1))
    : 0;

  const slug = grkit.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'recipe';
  const suffix = crypto.randomUUID().slice(0, 8);
  const maxBase = Math.max(1, 80 - idPrefix.length - suffix.length - 2);
  const id = `${idPrefix}-${slug.slice(0, maxBase)}-${suffix}`;

  return RecipeV1Schema.parse({
    schemaVersion: 1,
    id,
    name: grkit.name || 'GRKit Recipe',
    camera,
    notes: 'Imported from GRKit v1.6.0 RECIPES.TXT',
    tags: ['grkit'],
    look: {
      effect,
      saturation,
      hue,
      highLowKey,
      contrast,
      contrastHighlight,
      contrastShadow,
      sharpness,
      shading,
      clarity,
      exposureBias: Math.max(-3, Math.min(3, exposureBias)),
      grain,
      toning,
      filterEffect,
      chromeEffect: 'Off',
      chromeBlue: 'Off',
      dynamicRange: 'Off',
    },
    wb: {
      mode: wbMode,
      kelvin,
      shift: { a: shiftA, g: shiftG },
    },
  });
}
