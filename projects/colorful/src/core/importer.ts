import { grkitRecipeToRecipeV1, parseGrkitRecipesTxt } from './grkit.ts';
import {
  CAMERAS,
  RecipeV1Schema,
  validateRecipeV1,
  type CameraId,
  type RecipeV1,
} from './recipeV1.ts';

export type ImportFormat = 'recipe-v1-json' | 'colorful-toml' | 'web-text' | 'grkit-txt';

export interface ImportedRecipeEntry {
  readonly recipe: RecipeV1;
  readonly format: ImportFormat;
  readonly warnings: readonly string[];
  readonly skipped: readonly string[];
}

export interface ImportParseResult {
  readonly entries: readonly ImportedRecipeEntry[];
  readonly errors: readonly string[];
}

function norm(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function loose(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9+&]/g, '');
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'recipe';
}

function makeImportedId(name: string, index: number): string {
  const base = slugify(name);
  return `import-${base}-${index + 1}-${crypto.randomUUID().slice(0, 6)}`.slice(0, 80);
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

const FUJI_SIM_ALIASES: Readonly<Record<string, string>> = {
  provia: 'PROVIA/Standard',
  'provia standard': 'PROVIA/Standard',
  'provia/standard': 'PROVIA/Standard',
  velvia: 'Velvia/Vivid',
  'velvia vivid': 'Velvia/Vivid',
  'velvia/vivid': 'Velvia/Vivid',
  astia: 'ASTIA/Soft',
  'astia soft': 'ASTIA/Soft',
  'astia/soft': 'ASTIA/Soft',
  'classic chrome': 'Classic Chrome',
  'classic negative': 'Classic Neg.',
  'classic neg': 'Classic Neg.',
  'classic neg.': 'Classic Neg.',
  'nostalgic negative': 'Nostalgic Neg.',
  'nostalgic neg': 'Nostalgic Neg.',
  'nostalgic neg.': 'Nostalgic Neg.',
  'pro neg high': 'PRO Neg. Hi',
  'pro neg hi': 'PRO Neg. Hi',
  'pro neg. hi': 'PRO Neg. Hi',
  'pro neg standard': 'PRO Neg. Std',
  'pro neg std': 'PRO Neg. Std',
  'pro neg. std': 'PRO Neg. Std',
  eterna: 'ETERNA/Cinema',
  'eterna cinema': 'ETERNA/Cinema',
  'eterna/cinema': 'ETERNA/Cinema',
  'bleach bypass': 'ETERNA Bleach Bypass',
  'eterna bleach bypass': 'ETERNA Bleach Bypass',
  'reala ace': 'REALA ACE',
  acros: 'ACROS',
  'acros+ye': 'ACROS',
  'acros+r': 'ACROS',
  'acros+g': 'ACROS',
  monochrome: 'Monochrome',
  'monochrome+ye': 'Monochrome',
  'monochrome+r': 'Monochrome',
  'monochrome+g': 'Monochrome',
  sepia: 'Sepia',
};

const RICOH_EFFECT_ALIASES: Readonly<Record<string, string>> = {
  standard: 'Standard',
  vivid: 'Vivid',
  monotone: 'Monotone',
  'soft monotone': 'Soft Monotone',
  'hard monotone': 'Hard Monotone',
  'hi-contrast b&w': 'Hi-Contrast B&W',
  'high contrast b&w': 'Hi-Contrast B&W',
  'hi contrast bw': 'Hi-Contrast B&W',
  'positive film': 'Positive Film',
  'bleach bypass': 'Bleach Bypass',
  retro: 'Retro',
  'hdr tone': 'HDR Tone',
  'cross processing': 'Cross Processing',
  'negative film': 'Negative Film',
  'cinema (yellow)': 'Cinema (Yellow)',
  'cinema yellow': 'Cinema (Yellow)',
  'cinema (green)': 'Cinema (Green)',
  'cinema green': 'Cinema (Green)',
};

function normalizeCameraId(raw: unknown): CameraId {
  if (typeof raw !== 'string') return 'ricoh-gr4';
  const cleaned = norm(raw);
  if (cleaned === 'ricoh-gr4' || cleaned === 'gr4' || cleaned === 'gr iv' || cleaned === 'ricoh gr iv') return 'ricoh-gr4';
  if (cleaned === 'ricoh-gr3' || cleaned === 'gr3' || cleaned === 'gr iii' || cleaned === 'ricoh gr iii' || cleaned === 'gr iiix') return 'ricoh-gr3';
  if (cleaned === 'fuji-x100v' || cleaned === 'x100v' || cleaned === 'fujifilm x100v') return 'fuji-x100v';
  if (cleaned === 'fuji-x' || cleaned === 'fujifilm' || cleaned === 'fuji' || cleaned === 'fujifilm x' || cleaned === 'x100vi') return 'fuji-x';
  return 'ricoh-gr4';
}

function matchEffect(camera: CameraId, raw: string): { readonly effect: string; readonly filterFromSim?: RecipeV1['look']['filterEffect'] } {
  const cam = CAMERAS[camera];
  const n = norm(raw);

  let filterFromSim: RecipeV1['look']['filterEffect'] | undefined;
  if (/\+ye\b/i.test(raw)) filterFromSim = 'Yellow';
  else if (/\+r\b/i.test(raw)) filterFromSim = 'Red';
  else if (/\+g\b/i.test(raw)) filterFromSim = 'Green';

  if (cam.brand === 'fujifilm') {
    const aliased = FUJI_SIM_ALIASES[n] ?? raw;
    const found = cam.effects.find((e) => loose(e) === loose(aliased));
    if (found) return { effect: found, filterFromSim };
    return { effect: cam.effects[0], filterFromSim };
  }
  const aliased = RICOH_EFFECT_ALIASES[n] ?? raw;
  const found = cam.effects.find((e) => loose(e) === loose(aliased));
  return { effect: found ?? cam.effects[0] };
}

function matchWbMode(camera: CameraId, raw: string): string {
  const cam = CAMERAS[camera];
  const n = norm(raw);
  if (cam.brand === 'fujifilm') {
    if (n === 'tungsten' || n === 'incandescent') return 'Incandescent';
    if (n === 'color temp' || n === 'color temperature' || n === 'kelvin' || /\d{4,5}\s*k\b/i.test(n)) return 'Kelvin';
    if (n === 'auto ambience' || n === 'auto ambience priority' || n === 'auto warmth priority') return 'Auto Ambience Priority';
    if (n === 'auto white' || n === 'auto white priority') return 'Auto White Priority';
    if (n === 'cloudy') return 'Shade';
  } else {
    if (n === 'kelvin' || n === 'color temperature' || n === 'color temp' || n.startsWith('color temp')) return 'Color Temp';
    if (n === 'incandescent' || n === 'tungsten') return 'Tungsten';
    if (n === 'auto ambience priority' || n === 'auto warmth priority') return 'Auto Warmth Priority';
    if (n === 'auto white priority') return 'Auto White Priority';
  }
  const found = cam.wbModes.find((m) => loose(m) === loose(raw));
  if (found) return found;
  if (loose(raw).startsWith('auto')) return 'Auto';
  return 'Auto';
}

function normalizeToning(raw: unknown): RecipeV1['look']['toning'] {
  if (typeof raw !== 'string') return 'Off';
  const l = norm(raw);
  if (l === 'sepia') return 'Sepia';
  if (l === 'warm' || l === 'red' || l === 'yellow') return 'Warm';
  if (l === 'cool' || l === 'blue') return 'Cool';
  if (l === 'green') return 'Green';
  if (l === 'magenta' || l === 'purple') return 'Magenta';
  return 'Off';
}

function normalizeFilter(raw: unknown): RecipeV1['look']['filterEffect'] {
  if (typeof raw !== 'string') return 'Off';
  const l = norm(raw);
  if (l === 'yellow' || l === 'ye') return 'Yellow';
  if (l === 'orange') return 'Orange';
  if (l === 'red' || l === 'r') return 'Red';
  if (l === 'green' || l === 'g') return 'Green';
  return 'Off';
}

function normalizeStrength(raw: unknown): RecipeV1['look']['chromeEffect'] {
  if (typeof raw !== 'string') return 'Off';
  const l = norm(raw);
  if (l === 'strong') return 'Strong';
  if (l === 'weak') return 'Weak';
  return 'Off';
}

function normalizeDynamicRange(camera: CameraId, raw: unknown): string {
  const cam = CAMERAS[camera];
  if (typeof raw !== 'string') return cam.dynamicRangeOptions[0] ?? 'Off';
  const l = norm(raw);
  if (cam.brand === 'fujifilm') {
    if (l === 'dr400' || l === '400' || l === '400%') return 'DR400';
    if (l === 'dr200' || l === '200' || l === '200%') return 'DR200';
    if (l === 'dr100' || l === '100' || l === '100%') return 'DR100';
    if (l === 'dr-auto' || l === 'auto') return 'Auto';
    return 'Auto';
  }
  const match = cam.dynamicRangeOptions.find((o) => o.toLowerCase() === l);
  return match ?? 'Off';
}

function num(val: unknown, fallback = 0): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const m = /^\s*([+-]?\d+(?:\.\d+)?)/.exec(val);
    if (m) return Number(m[1]);
  }
  return fallback;
}

function convertPortableOrWireObject(
  obj: Record<string, unknown>,
  index: number,
  format: ImportFormat,
  fallbackName?: string,
): ImportedRecipeEntry {
  // Fast path: already a valid full RecipeV1
  if (obj.schemaVersion === 1) {
    const check = validateRecipeV1(obj);
    if (check.ok) {
      return { recipe: check.recipe, format, warnings: [], skipped: [] };
    }
  }

  const warnings: string[] = [];
  const skipped: string[] = [];
  const rawLook = (obj.look && typeof obj.look === 'object' ? obj.look : {}) as Record<string, unknown>;
  const rawWb = (obj.wb && typeof obj.wb === 'object' ? obj.wb : {}) as Record<string, unknown>;

  let camera = normalizeCameraId(obj.camera);
  if (!obj.camera && typeof rawLook.film_simulation === 'string') {
    camera = 'fuji-x';
  }
  const cam = CAMERAS[camera];

  // Upgrade fuji-x100v to fuji-x if a Fuji X-only sim is used
  const rawEffect = String(rawLook.effect ?? rawLook.image_control ?? rawLook.film_simulation ?? cam.effects[0]);
  if (camera === 'fuji-x100v' && !cam.effects.some((e) => loose(e) === loose(FUJI_SIM_ALIASES[norm(rawEffect)] ?? rawEffect))) {
    if (CAMERAS['fuji-x'].effects.some((e) => loose(e) === loose(FUJI_SIM_ALIASES[norm(rawEffect)] ?? rawEffect))) {
      camera = 'fuji-x';
      warnings.push(`Upgraded camera target to Fujifilm X-Series to support "${rawEffect}".`);
    }
  }
  const finalCam = CAMERAS[camera];
  const { effect, filterFromSim } = matchEffect(camera, rawEffect);

  const name = typeof obj.name === 'string' && obj.name.trim().length > 0
    ? obj.name.trim().slice(0, 80)
    : (fallbackName ?? `Imported Recipe ${index + 1}`).slice(0, 80);

  const id = typeof obj.id === 'string' && obj.id.trim().length > 0 && !obj.id.startsWith('starter-')
    ? obj.id.trim().slice(0, 80)
    : makeImportedId(name, index);

  let grain: RecipeV1['look']['grain'] = 'Off';
  if (finalCam.brand === 'fujifilm') {
    const rawGrain = typeof rawLook.grain === 'string' ? rawLook.grain : null;
    if (rawGrain && finalCam.grainOptions.includes(rawGrain)) {
      grain = rawGrain as RecipeV1['look']['grain'];
    } else if (typeof rawLook.grain_roughness === 'string' && norm(rawLook.grain_roughness) !== 'off') {
      const rough = norm(rawLook.grain_roughness) === 'strong' ? 'Strong' : 'Weak';
      const size = typeof rawLook.grain_size === 'string' && norm(rawLook.grain_size) === 'large' ? 'Large' : 'Small';
      grain = `${rough} ${size}` as RecipeV1['look']['grain'];
    }
  } else if (finalCam.supportsGrain) {
    const rawGrain = typeof rawLook.grain === 'string' ? norm(rawLook.grain) : '';
    if (rawGrain === 'on' || rawGrain === 'weak' || rawGrain === 'medium' || rawGrain === 'strong') {
      const strVal = num(rawLook.grain_strength, rawGrain === 'strong' ? 3 : rawGrain === 'medium' ? 2 : 1);
      grain = strVal >= 3 ? 'Strong' : strVal === 2 ? 'Medium' : 'Weak';
    }
  }

  const rawShift = (rawWb.shift && typeof rawWb.shift === 'object' ? rawWb.shift : {}) as Record<string, unknown>;
  let shiftA = 0;
  let shiftG = 0;
  if (finalCam.brand === 'ricoh') {
    shiftA = clamp(Math.round(num(rawShift.a ?? rawShift.a_b, 0)), finalCam.wbShiftRange.a.min, finalCam.wbShiftRange.a.max);
    shiftG = clamp(Math.round(num(rawShift.g ?? rawShift.g_m, 0)), finalCam.wbShiftRange.g.min, finalCam.wbShiftRange.g.max);
  } else {
    shiftA = clamp(Math.round(num(rawShift.a ?? rawShift.r, 0)), finalCam.wbShiftRange.a.min, finalCam.wbShiftRange.a.max);
    shiftG = clamp(Math.round(num(rawShift.g ?? rawShift.b, 0)), finalCam.wbShiftRange.g.min, finalCam.wbShiftRange.g.max);
  }

  const wbMode = matchWbMode(camera, typeof rawWb.mode === 'string' ? rawWb.mode : 'Auto');
  const rawKelvin = rawWb.kelvin !== undefined && rawWb.kelvin !== null ? Math.round(num(rawWb.kelvin, 5600)) : null;
  const kelvin = wbMode === 'Color Temp' || wbMode === 'Kelvin'
    ? clamp(rawKelvin ?? 5600, 2000, 12000)
    : null;

  const rawNotes = typeof obj.notes === 'string' ? obj.notes.trim().slice(0, 400) : '';
  const rawTags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim().slice(0, 32)).slice(0, 12)
    : ['imported'];

  const recipe = RecipeV1Schema.parse({
    schemaVersion: 1,
    id,
    name,
    camera,
    notes: rawNotes,
    tags: rawTags,
    look: {
      effect,
      saturation: clamp(Math.round(num(rawLook.saturation ?? rawLook.color, 0)), finalCam.lookRanges.saturation.min, finalCam.lookRanges.saturation.max),
      hue: finalCam.lookRanges.hue ? clamp(Math.round(num(rawLook.hue, 0)), finalCam.lookRanges.hue.min, finalCam.lookRanges.hue.max) : 0,
      highLowKey: finalCam.lookRanges.highLowKey ? clamp(Math.round(num(rawLook.highLowKey ?? rawLook.key, 0)), finalCam.lookRanges.highLowKey.min, finalCam.lookRanges.highLowKey.max) : 0,
      contrast: clamp(Math.round(num(rawLook.contrast, 0)), finalCam.lookRanges.contrast.min, finalCam.lookRanges.contrast.max),
      contrastHighlight: clamp(Math.round(num(rawLook.contrastHighlight ?? rawLook.contrast_highlight ?? rawLook.highlight, 0)), finalCam.lookRanges.contrastHighlight.min, finalCam.lookRanges.contrastHighlight.max),
      contrastShadow: clamp(Math.round(num(rawLook.contrastShadow ?? rawLook.contrast_shadow ?? rawLook.shadow, 0)), finalCam.lookRanges.contrastShadow.min, finalCam.lookRanges.contrastShadow.max),
      sharpness: clamp(Math.round(num(rawLook.sharpness, 0)), finalCam.lookRanges.sharpness.min, finalCam.lookRanges.sharpness.max),
      shading: finalCam.lookRanges.shading ? clamp(Math.round(num(rawLook.shading, 0)), finalCam.lookRanges.shading.min, finalCam.lookRanges.shading.max) : 0,
      clarity: clamp(Math.round(num(rawLook.clarity, 0)), finalCam.lookRanges.clarity.min, finalCam.lookRanges.clarity.max),
      exposureBias: Number(clamp(num(rawLook.exposureBias ?? rawLook.exposure_bias, 0), -3, 3).toFixed(1)),
      grain,
      toning: normalizeToning(rawLook.toning),
      filterEffect: filterFromSim ?? normalizeFilter(rawLook.filterEffect ?? rawLook.filter_effect),
      chromeEffect: finalCam.supportsChromeEffect ? normalizeStrength(rawLook.chromeEffect ?? rawLook.color_chrome) : 'Off',
      chromeBlue: finalCam.supportsChromeBlue ? normalizeStrength(rawLook.chromeBlue ?? rawLook.color_chrome_blue) : 'Off',
      dynamicRange: normalizeDynamicRange(camera, rawLook.dynamicRange ?? rawLook.dynamic_range),
    },
    wb: {
      mode: wbMode,
      kelvin,
      shift: { a: shiftA, g: shiftG },
    },
  });

  return { recipe, format, warnings, skipped };
}

// ---------------------------------------------------------------------------
// Lightweight pure-TS TOML parser for colorful recipe files
// ---------------------------------------------------------------------------

function stripTomlComment(line: string): string {
  let inQuotes = false;
  let quoteChar = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '\\' && quoteChar === '"') {
        i += 1;
      } else if (ch === quoteChar) {
        inQuotes = false;
      }
    } else if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inQuotes = false;
  let quoteChar = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      current += ch;
      if (ch === '\\' && quoteChar === '"' && i + 1 < text.length) {
        i += 1;
        current += text[i];
      } else if (ch === quoteChar) {
        inQuotes = false;
      }
    } else if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
      current += ch;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      current += ch;
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === delimiter && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeTomlKey(key: string): void {
  if (FORBIDDEN_TOML_KEYS.has(key)) {
    throw new Error(`Disallowed TOML key: ${key}`);
  }
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^[+-]?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^[+-]?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const out = Object.create(null) as Record<string, unknown>;
    for (const pair of splitTopLevel(inner, ',')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const k = pair.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      const v = parseTomlValue(pair.slice(eq + 1));
      if (k) {
        assertSafeTomlKey(k);
        out[k] = v;
      }
    }
    return out;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((item) => parseTomlValue(item));
  }
  return s;
}

export function parseColorfulToml(text: string): Record<string, unknown> {
  const root = Object.create(null) as Record<string, unknown>;
  let section: Record<string, unknown> = root;
  let skippingArrayTable = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith('[[') && line.endsWith(']]')) {
      skippingArrayTable = true;
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      skippingArrayTable = false;
      const path = line
        .slice(1, -1)
        .trim()
        .split('.')
        .map((p) => p.trim().replace(/^["']|["']$/g, ''));
      let cursor: Record<string, unknown> = root;
      for (const seg of path) {
        if (!seg) continue;
        assertSafeTomlKey(seg);
        if (
          !Object.prototype.hasOwnProperty.call(cursor, seg) ||
          !cursor[seg] ||
          typeof cursor[seg] !== 'object'
        ) {
          cursor[seg] = Object.create(null);
        }
        cursor = cursor[seg] as Record<string, unknown>;
      }
      section = cursor;
      continue;
    }

    if (skippingArrayTable) continue;

    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const value = parseTomlValue(line.slice(eq + 1));
    if (key) {
      assertSafeTomlKey(key);
      section[key] = value;
    }
  }

  return root;
}

// ---------------------------------------------------------------------------
// Pasted Label: value web recipe text parser (Fuji X & Ricoh GR formats)
// ---------------------------------------------------------------------------

const WEB_LABEL_MAP: Readonly<Record<string, string>> = {
  'film simulation': 'film_simulation',
  'image control': 'image_control',
  'image control effect': 'image_control',
  effect: 'image_control',
  base: 'image_control',
  saturation: 'saturation',
  color: 'color',
  colour: 'color',
  hue: 'hue',
  'high/low key': 'key',
  'high / low key': 'key',
  'high/low key adjustment': 'key',
  'high/low key adjust': 'key',
  'key (brightness)': 'key',
  'key (high/low key)': 'key',
  key: 'key',
  contrast: 'contrast',
  'contrast (highlight)': 'contrast_highlight',
  'contrast highlight': 'contrast_highlight',
  highlight: 'highlight',
  highlights: 'highlight',
  'highlight tone': 'highlight',
  'contrast (shadow)': 'contrast_shadow',
  'contrast shadow': 'contrast_shadow',
  shadow: 'shadow',
  shadows: 'shadow',
  'shadow tone': 'shadow',
  sharpness: 'sharpness',
  shading: 'shading',
  'peripheral shading': 'shading',
  clarity: 'clarity',
  'color chrome effect': 'color_chrome',
  'color chrome': 'color_chrome',
  'color chrome fx blue': 'color_chrome_blue',
  'color chrome blue': 'color_chrome_blue',
  'dynamic range': 'dynamic_range',
  toning: 'toning',
  'filter effect': 'filter_effect',
  'exposure compensation': 'exposure_bias',
  'exposure bias': 'exposure_bias',
};

function parseRicohShiftText(text: string): { readonly a_b: number; readonly g_m: number } {
  const totals: Record<string, number> = { A: 0, B: 0, G: 0, M: 0 };
  const regex = /\b([ABGM])\s*:?\s*([+-]?\d+)/gi;
  let match = regex.exec(text);
  while (match !== null) {
    const axis = match[1].toUpperCase();
    totals[axis] += Number.parseInt(match[2], 10);
    match = regex.exec(text);
  }
  return { a_b: totals.A - totals.B, g_m: totals.M - totals.G };
}

function parseWebRecipeText(text: string, fallbackName?: string): ImportedRecipeEntry {
  const lines = text.split(/\r?\n/);
  const fields = new Map<string, string>();
  let inferredName = fallbackName;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) {
      if (!inferredName && trimmed.length <= 64 && !trimmed.startsWith('http')) {
        inferredName = trimmed.replace(/^#+\s*/, '');
      }
      continue;
    }
    const label = norm(trimmed.slice(0, colon));
    const value = trimmed.slice(colon + 1).trim();
    if (label && value) {
      fields.set(label, value);
    }
  }

  const isFuji = fields.has('film simulation');
  const isRicoh = fields.has('image control') || fields.has('image control effect') || fields.has('effect') || fields.has('base');
  if (!isFuji && !isRicoh) {
    throw new Error('Could not detect "Film Simulation:" or "Image Control:" line in pasted recipe text.');
  }

  const camera: CameraId = isFuji ? 'fuji-x' : 'ricoh-gr4';
  const look: Record<string, unknown> = {};
  const wb: Record<string, unknown> = { mode: 'Auto' };
  const shift: Record<string, number> = {};
  const skipped: string[] = [];

  for (const [label, value] of fields.entries()) {
    if (label === 'name' || label === 'recipe' || label === 'title') {
      inferredName = value;
      continue;
    }
    if (label === 'white balance' || (label === 'wb value' && !isFuji)) {
      const head = value.split(',')[0].trim();
      const kelvinMatch = /(\d{4,5})\s*K\b/i.exec(value);
      if (kelvinMatch) {
        wb.mode = isFuji ? 'Kelvin' : 'Color Temp';
        wb.kelvin = Number.parseInt(kelvinMatch[1], 10);
      } else {
        wb.mode = matchWbMode(camera, head);
      }
      if (isFuji) {
        const re = /([+-]?\d+)\s*(Red|Blue)\b|\b(R|B)\s*:?\s*([+-]?\d+)/gi;
        let m = re.exec(value);
        while (m !== null) {
          if (m[1] && m[2]) {
            shift[m[2].toLowerCase() === 'red' ? 'r' : 'b'] = Number.parseInt(m[1], 10);
          } else if (m[3] && m[4]) {
            shift[m[3].toLowerCase()] = Number.parseInt(m[4], 10);
          }
          m = re.exec(value);
        }
      } else {
        const rest = value.includes(',') ? value.slice(value.indexOf(',') + 1) : value;
        const parsed = parseRicohShiftText(rest);
        if (parsed.a_b !== 0) shift.a_b = parsed.a_b;
        if (parsed.g_m !== 0) shift.g_m = parsed.g_m;
      }
      continue;
    }

    if ((label === 'wb compensation' || label === 'wb fine adjustment' || label === 'wb shift') && !isFuji) {
      const parsed = parseRicohShiftText(value);
      if (parsed.a_b !== 0) shift.a_b = parsed.a_b;
      if (parsed.g_m !== 0) shift.g_m = parsed.g_m;
      continue;
    }

    if (label === 'grain effect' && isFuji) {
      const parts = value.split(/[,/\s]+/).map((p) => p.trim().toLowerCase()).filter(Boolean);
      if (parts[0] === 'off') {
        look.grain_roughness = 'Off';
      } else if (parts[0] === 'weak' || parts[0] === 'strong') {
        look.grain_roughness = parts[0] === 'strong' ? 'Strong' : 'Weak';
        look.grain_size = parts[1] === 'large' ? 'Large' : 'Small';
      } else {
        skipped.push(`${label}: ${value}`);
      }
      continue;
    }

    if ((label === 'grain' || label === 'grain effect' || label === 'grain size/intensity') && !isFuji) {
      const digits = value.match(/\d+/g);
      if (digits && digits.length >= 2) {
        look.grain = 'On';
        look.grain_size = Number.parseInt(digits[0], 10);
        look.grain_strength = Number.parseInt(digits[1], 10);
      } else if (/strong|high|3/i.test(value)) {
        look.grain = 'Strong';
      } else if (/med|2/i.test(value)) {
        look.grain = 'Medium';
      } else if (/weak|low|on|1/i.test(value)) {
        look.grain = 'Weak';
      } else if (/off|0/i.test(value)) {
        look.grain = 'Off';
      } else {
        skipped.push(`${label}: ${value}`);
      }
      continue;
    }

    const mapped = WEB_LABEL_MAP[label];
    if (mapped) {
      if (!isFuji && mapped === 'highlight') look.contrast_highlight = value;
      else if (!isFuji && mapped === 'shadow') look.contrast_shadow = value;
      else look[mapped] = value;
    } else {
      skipped.push(`${label}: ${value}`);
    }
  }

  if (Object.keys(shift).length > 0) {
    wb.shift = shift;
  }

  const entry = convertPortableOrWireObject(
    {
      name: inferredName ?? (isFuji ? 'Imported Fuji Recipe' : 'Imported Ricoh Recipe'),
      camera,
      notes: skipped.length > 0 ? `Unmapped fields: ${skipped.join('; ')}`.slice(0, 400) : '',
      look,
      wb,
    },
    0,
    'web-text',
    inferredName,
  );

  return {
    ...entry,
    skipped,
  };
}

function looksLikeGrkitTxt(text: string): boolean {
  const tokens = text.trim().split(/\s+/);
  if (tokens.length < 2 || tokens.length % 2 !== 0) return false;
  return /^99100\d{4}$/.test(tokens[0]) && /^\d+$/.test(tokens[1]);
}

function looksLikeToml(text: string): boolean {
  return (
    /^\s*\[\s*(look|wb)\s*\]\s*(?:#.*)?$/m.test(text)
    || /^\s*(camera|name)\s*=\s*["']/m.test(text)
    || (/^\s*\[\s*[A-Za-z0-9_."'-]+\s*\]\s*(?:#.*)?$/m.test(text) && /^\s*[A-Za-z0-9_."'-]+\s*=/m.test(text))
  );
}

export function importRecipesFromText(rawText: string, filename?: string): ImportParseResult {
  const text = rawText.trim();
  if (!text) {
    return { entries: [], errors: ['Input is empty.'] };
  }

  const baseName = filename ? filename.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() : undefined;
  const isToml = (Boolean(filename && filename.toLowerCase().endsWith('.toml')))
    || (!text.startsWith('{') && looksLikeToml(text));

  // 1. JSON (single RecipeV1 / portable recipe / array / { recipes: [...] })
  if (!isToml && (text.startsWith('{') || text.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(text);
      const items: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { recipes?: unknown[] }).recipes)
          ? (parsed as { recipes: unknown[] }).recipes
          : [parsed];

      const entries: ImportedRecipeEntry[] = [];
      const errors: string[] = [];
      items.forEach((item, idx) => {
        if (!item || typeof item !== 'object') {
          errors.push(`JSON item #${idx + 1} is not an object.`);
          return;
        }
        try {
          entries.push(convertPortableOrWireObject(item as Record<string, unknown>, idx, 'recipe-v1-json', baseName));
        } catch (error) {
          errors.push(`JSON item #${idx + 1}: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      return { entries, errors };
    } catch (error) {
      return {
        entries: [],
        errors: [`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
  }

  // 2. GRKit v1.6.0 RECIPES.TXT
  if (looksLikeGrkitTxt(text)) {
    const parsed = parseGrkitRecipesTxt(text, 'gr4');
    const entries: ImportedRecipeEntry[] = parsed.recipes.map((r) => ({
      recipe: grkitRecipeToRecipeV1(r),
      format: 'grkit-txt',
      warnings: r.look.kind === 'effect'
        ? ['The custom .GRF effect was mapped to "Standard". Colorful cannot reproduce the original effect.']
        : [],
      skipped: [],
    }));
    const errors = parsed.invalidSlots.map((s) => `GRKit slot #${s.slot + 1}: ${s.error}`);
    if (entries.length === 0 && errors.length === 0) {
      errors.push('No valid GRKit recipes found in RECIPES.TXT.');
    }
    return { entries, errors };
  }

  // 3. Colorful TOML
  if ((filename && filename.toLowerCase().endsWith('.toml')) || looksLikeToml(text)) {
    try {
      const obj = parseColorfulToml(text);
      if (!obj.look && !obj.camera && !obj.wb) {
        return { entries: [], errors: ['TOML file missing [look] or camera definition.'] };
      }
      return {
        entries: [convertPortableOrWireObject(obj, 0, 'colorful-toml', baseName)],
        errors: [],
      };
    } catch (error) {
      return {
        entries: [],
        errors: [`Invalid TOML: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
  }

  // 4. Pasted Label: value web recipe text
  try {
    return {
      entries: [parseWebRecipeText(text, baseName)],
      errors: [],
    };
  } catch (error) {
    return {
      entries: [],
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
}
