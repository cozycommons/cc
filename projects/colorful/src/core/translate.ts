import {
  CAMERAS,
  RecipeV1Schema,
  type CameraId,
  type RecipeV1,
} from './recipeV1.ts';

/**
 * Orthonormal 45-degree chromatic projection between Ricoh (A/B, G/M in ±14)
 * and Fujifilm (R, B in ±9):
 *   Amber (+a_b)   = +R, -B
 *   Blue (-a_b)    = -R, +B
 *   Magenta (+g_m) = +R, +B
 *   Green (-g_m)   = -R, -B
 */
export const WB_SHIFT_PROJECTION_SCALE = 9 / (14 * Math.SQRT2);

const RICOH_MONO_EFFECTS = new Set([
  'Monotone',
  'Soft Monotone',
  'Hard Monotone',
  'Hi-Contrast B&W',
]);

const FUJI_MONO_EFFECTS = new Set([
  'ACROS',
  'Monochrome',
  'Sepia',
]);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

function clampInt(value: number, min: number, max: number): number {
  return normalizeZero(clamp(Math.round(value), min, max));
}

function fmtSigned(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}

export interface ShiftProjectionResult {
  readonly a: number;
  readonly g: number;
  readonly notes: readonly string[];
}

export function ricohToFujiWbShift(a_b: number, g_m: number): ShiftProjectionResult {
  const notes: string[] = [];
  if (a_b === 0 && g_m === 0) {
    return { a: 0, g: 0, notes };
  }
  const rawR = (a_b + g_m) * WB_SHIFT_PROJECTION_SCALE;
  const rawB = (-a_b + g_m) * WB_SHIFT_PROJECTION_SCALE;
  const r = clampInt(rawR, -9, 9);
  const b = clampInt(rawB, -9, 9);
  if (Math.abs(rawR) > 9.4 || Math.abs(rawB) > 9.4) {
    notes.push(
      `WB shift clipped to Fuji ±9 limit (Ricoh A/B ${fmtSigned(a_b)}, G/M ${fmtSigned(g_m)} -> R ${fmtSigned(r)}, B ${fmtSigned(b)}).`,
    );
  }
  return { a: r, g: b, notes };
}

export function fujiToRicohWbShift(r: number, b: number): ShiftProjectionResult {
  const notes: string[] = [];
  if (r === 0 && b === 0) {
    return { a: 0, g: 0, notes };
  }
  const rawAb = (r - b) / (2 * WB_SHIFT_PROJECTION_SCALE);
  const rawGm = (r + b) / (2 * WB_SHIFT_PROJECTION_SCALE);
  const a_b = clampInt(rawAb, -14, 14);
  const g_m = clampInt(rawGm, -14, 14);
  if (Math.abs(rawAb) > 14.4 || Math.abs(rawGm) > 14.4) {
    notes.push(
      `WB shift clipped to Ricoh ±14 limit (Fuji R ${fmtSigned(r)}, B ${fmtSigned(b)} -> A/B ${fmtSigned(a_b)}, G/M ${fmtSigned(g_m)}).`,
    );
  }
  return { a: a_b, g: g_m, notes };
}

function ricohToneToFuji(value: number): number {
  const mapped = value <= 0 ? value * 0.5 : value;
  return clampInt(mapped, -2, 4);
}

function fujiToneToRicoh(value: number): number {
  return value < 0 ? value * 2 : value;
}

export interface TranslationResult {
  readonly recipe: RecipeV1;
  readonly sourceCamera: CameraId;
  readonly targetCamera: CameraId;
  readonly fidelityNotes: readonly string[];
  readonly summary: string;
}

function translateRicohToFuji(source: RecipeV1, targetCamera: 'fuji-x100v' | 'fuji-x'): TranslationResult {
  const dst = CAMERAS[targetCamera];
  const notes: string[] = [];
  const { look, wb } = source;
  const ic = look.effect;
  const isMono = RICOH_MONO_EFFECTS.has(ic);

  let sim = 'PROVIA/Standard';
  let contrastBias = 0;
  let colorBias = 0;

  if (ic === 'Standard') {
    sim = look.saturation <= -2 ? 'PRO Neg. Std' : 'PROVIA/Standard';
  } else if (ic === 'Vivid') {
    sim = 'Velvia/Vivid';
  } else if (ic === 'Positive Film') {
    if (look.saturation >= 2 && look.contrast >= 1) {
      sim = 'Velvia/Vivid';
      colorBias = -1;
    } else if (look.saturation <= -1) {
      sim = 'Classic Chrome';
    } else {
      sim = 'PROVIA/Standard';
      notes.push('Positive Film mapped to PROVIA/Standard (try Classic Chrome for cooler documentary blues).');
    }
  } else if (ic === 'Negative Film') {
    if ((look.contrast <= -1 || look.contrastShadow <= -2) && dst.effects.includes('Nostalgic Neg.')) {
      sim = 'Nostalgic Neg.';
    } else if (look.saturation <= 0 && look.contrast >= 1) {
      sim = 'PRO Neg. Hi';
    } else {
      sim = 'Classic Neg.';
    }
  } else if (ic === 'Cinema (Yellow)') {
    sim = look.contrast <= -1 && look.saturation <= 0 ? 'ETERNA/Cinema' : 'Classic Chrome';
    notes.push(`Ricoh Cinema (Yellow) cinema curve approximated on ${sim}.`);
  } else if (ic === 'Cinema (Green)') {
    sim = 'ETERNA/Cinema';
    notes.push('Ricoh Cinema (Green) teal/green cinema curve approximated on ETERNA/Cinema.');
  } else if (ic === 'Bleach Bypass') {
    if (dst.effects.includes('ETERNA Bleach Bypass')) {
      sim = 'ETERNA Bleach Bypass';
    } else {
      sim = 'Classic Chrome';
      contrastBias = 1.5;
      colorBias = -2;
      notes.push(`${dst.label} lacks ETERNA Bleach Bypass; approximated with muted, high-contrast Classic Chrome.`);
    }
  } else if (ic === 'Retro') {
    sim = dst.effects.includes('Nostalgic Neg.') ? 'Nostalgic Neg.' : 'Classic Chrome';
    notes.push(`Ricoh Retro vintage fade approximated on ${sim}.`);
  } else if (ic === 'Cross Processing') {
    sim = 'Classic Neg.';
    notes.push('Ricoh Cross Processing channel crossover has no direct Fuji equivalent; approximated via Classic Neg.');
  } else if (ic === 'HDR Tone') {
    sim = 'Velvia/Vivid';
    notes.push('Ricoh HDR Tone local tone-mapping approximated with Velvia/Vivid + DR400.');
  } else if (ic === 'Monotone') {
    sim = look.toning === 'Sepia' ? 'Sepia' : 'Monochrome';
  } else if (ic === 'Soft Monotone') {
    sim = look.toning === 'Sepia' ? 'Sepia' : 'Monochrome';
    contrastBias = -1.5;
  } else if (ic === 'Hard Monotone') {
    sim = look.toning === 'Sepia' ? 'Sepia' : 'ACROS';
    contrastBias = 0.5;
  } else if (ic === 'Hi-Contrast B&W') {
    sim = look.toning === 'Sepia' ? 'Sepia' : 'ACROS';
    contrastBias = 1.5;
  }

  let grain: RecipeV1['look']['grain'] = 'Off';
  if (look.grain !== 'Off') {
    if (look.grain === 'Strong') {
      grain = 'Strong Large';
    } else if (look.grain === 'Medium') {
      grain = 'Weak Large';
      notes.push('Ricoh Medium grain quantized to Fuji Weak Large.');
    } else {
      grain = 'Weak Small';
    }
  }

  let chromeEffect: RecipeV1['look']['chromeEffect'] = 'Off';
  let chromeBlue: RecipeV1['look']['chromeBlue'] = 'Off';
  if (!isMono) {
    if ((ic === 'Positive Film' || ic === 'Vivid') && look.saturation >= 2) {
      chromeEffect = 'Strong';
      chromeBlue = 'Weak';
    } else if (ic === 'Negative Film' || ic === 'Cinema (Yellow)' || ic === 'Cinema (Green)') {
      chromeEffect = 'Weak';
    }
  }

  let dynamicRange = 'Auto';
  if (ic === 'HDR Tone') {
    dynamicRange = 'DR400';
  } else if (look.dynamicRange === 'High') {
    dynamicRange = 'DR400';
  } else if (look.dynamicRange === 'Medium' || look.dynamicRange === 'Low') {
    dynamicRange = 'DR200';
  } else if (look.dynamicRange === 'Off') {
    dynamicRange = 'DR100';
  }

  const effHi = clamp(look.contrastHighlight + 0.5 * look.contrast + contrastBias, -4, 4);
  const effSh = clamp(look.contrastShadow + 0.5 * look.contrast + contrastBias, -4, 4);
  const highlight = ricohToneToFuji(effHi);
  const shadow = ricohToneToFuji(effSh);

  const saturation = isMono ? 0 : clampInt(look.saturation + colorBias, -4, 4);
  const sharpness = clampInt(look.sharpness, -4, 4);
  const clarity = clampInt((look.clarity * 5) / 4, -5, 5);

  if (look.hue !== 0) {
    notes.push(`Ricoh Hue (${fmtSigned(look.hue)}) has no direct Fuji slider; global hue rotation omitted.`);
  }
  if (look.highLowKey !== 0) {
    const ev = (look.highLowKey * 0.33).toFixed(1);
    notes.push(`Ricoh High/Low Key (${fmtSigned(look.highLowKey)}) has no Fuji slider; approximate with ~${Number(ev) >= 0 ? `+${ev}` : ev} EV.`);
  }
  if (look.shading !== 0) {
    notes.push(`Ricoh Shading (${fmtSigned(look.shading)}) corner vignette has no Fuji in-camera equivalent.`);
  }
  if (look.toning !== 'Off' && look.toning !== 'Sepia') {
    notes.push(`Ricoh Toning (${look.toning}) has no direct Fuji recipe slot field; adjust WB shift or Monochromatic Color.`);
  }

  const wbModeMap: Record<string, string> = {
    Auto: 'Auto',
    'Multi Auto': 'Auto',
    'Auto White Priority': 'Auto White Priority',
    'Auto Warmth Priority': 'Auto Ambience Priority',
    Daylight: 'Daylight',
    Shade: 'Shade',
    Cloudy: 'Shade',
    'Fluorescent D': 'Fluorescent 1',
    'Fluorescent N': 'Fluorescent 2',
    'Fluorescent W': 'Fluorescent 3',
    'Fluorescent L': 'Fluorescent 3',
    Tungsten: 'Incandescent',
    CTE: 'Auto Ambience Priority',
    Manual: 'Auto',
    'Color Temp': 'Kelvin',
  };
  const nextWbMode = wbModeMap[wb.mode] ?? 'Auto';
  if (wb.mode === 'Cloudy') {
    notes.push('Fuji lacks a Cloudy preset; mapped to Shade (or use Kelvin 6500K).');
  } else if (wb.mode === 'CTE') {
    notes.push('Ricoh CTE intensifies ambient casts; approximated with Auto Ambience Priority.');
  } else if (wb.mode === 'Manual') {
    notes.push('Ricoh Manual custom WB cannot be transferred; mapped to Auto.');
  }

  const shiftProj = ricohToFujiWbShift(wb.shift.a, wb.shift.g);
  notes.push(...shiftProj.notes);

  const translated = RecipeV1Schema.parse({
    schemaVersion: 1,
    id: `recipe-${crypto.randomUUID().slice(0, 8)}`,
    name: `${source.name.replace(/\s*\([^)]*\)\s*$/, '').trim()} (${dst.shortLabel})`.slice(0, 80),
    camera: targetCamera,
    notes: `Translated from ${CAMERAS[source.camera].label}. ${notes.join(' ')}`.trim().slice(0, 400),
    tags: [...new Set([...source.tags.filter((t) => t !== 'starter'), 'translated'])].slice(0, 12),
    look: {
      effect: sim,
      saturation,
      hue: 0,
      highLowKey: 0,
      contrast: clampInt(look.contrast, -4, 4),
      contrastHighlight: highlight,
      contrastShadow: shadow,
      sharpness,
      shading: 0,
      clarity,
      exposureBias: look.exposureBias,
      grain,
      toning: sim === 'Sepia' ? 'Sepia' : 'Off',
      filterEffect: isMono ? look.filterEffect : 'Off',
      chromeEffect,
      chromeBlue,
      dynamicRange,
    },
    wb: {
      mode: nextWbMode,
      kelvin: nextWbMode === 'Kelvin' ? (wb.kelvin ?? 5600) : null,
      shift: { a: shiftProj.a, g: shiftProj.g },
    },
  });

  const summary = `${sim} · Color ${fmtSigned(saturation)} · H${fmtSigned(highlight)}/S${fmtSigned(shadow)} · R${fmtSigned(shiftProj.a)} B${fmtSigned(shiftProj.g)}`;
  return {
    recipe: translated,
    sourceCamera: source.camera,
    targetCamera,
    fidelityNotes: [...new Set(notes)],
    summary,
  };
}

function translateFujiToRicoh(source: RecipeV1, targetCamera: 'ricoh-gr4' | 'ricoh-gr3'): TranslationResult {
  const dst = CAMERAS[targetCamera];
  const notes: string[] = [];
  const { look, wb } = source;
  const sim = look.effect;
  const isMono = FUJI_MONO_EFFECTS.has(sim);

  let ic = 'Standard';
  let satBias = 0;
  let contrastBias = 0;
  let toning: RecipeV1['look']['toning'] = 'Off';

  if (sim === 'PROVIA/Standard') {
    ic = look.saturation >= 2 || look.chromeEffect === 'Strong' ? 'Positive Film' : 'Standard';
  } else if (sim === 'Velvia/Vivid') {
    ic = look.saturation <= 0 ? 'Positive Film' : 'Vivid';
  } else if (sim === 'ASTIA/Soft') {
    ic = 'Standard';
    notes.push('Fuji ASTIA/Soft skin-and-sky curve approximated on Ricoh Standard.');
  } else if (sim === 'Classic Chrome') {
    ic = 'Positive Film';
    satBias = -1;
    notes.push('Fuji Classic Chrome documentary palette mapped to Positive Film with -1 saturation offset.');
  } else if (sim === 'REALA ACE') {
    ic = 'Standard';
    contrastBias = 1;
    notes.push('Fuji REALA ACE modern neutral contrast mapped to Ricoh Standard (+1 contrast).');
  } else if (sim === 'PRO Neg. Hi') {
    ic = 'Negative Film';
    contrastBias = 1;
  } else if (sim === 'PRO Neg. Std') {
    ic = 'Negative Film';
    contrastBias = -1;
  } else if (sim === 'Classic Neg.') {
    ic = 'Negative Film';
  } else if (sim === 'Nostalgic Neg.') {
    ic = 'Negative Film';
    notes.push('Fuji Nostalgic Neg. warm shadow curve mapped to Negative Film (try Retro for heavier fade).');
  } else if (sim === 'ETERNA/Cinema') {
    if (dst.effects.includes('Cinema (Green)')) {
      ic = 'Cinema (Green)';
      notes.push('Fuji ETERNA/Cinema mapped to Ricoh Cinema (Green).');
    } else {
      ic = 'Negative Film';
      notes.push('GR III lacks Cinema (Green); Fuji ETERNA/Cinema approximated on flat Negative Film.');
    }
    contrastBias = -1;
  } else if (sim === 'ETERNA Bleach Bypass') {
    ic = 'Bleach Bypass';
  } else if (sim === 'ACROS') {
    if (look.contrastShadow >= 2 || look.contrastHighlight >= 2) ic = 'Hi-Contrast B&W';
    else if (look.contrastShadow >= 1) ic = 'Hard Monotone';
    else ic = 'Monotone';
  } else if (sim === 'Monochrome') {
    ic = look.contrastHighlight <= -1 && look.contrastShadow <= -1 ? 'Soft Monotone' : 'Monotone';
  } else if (sim === 'Sepia') {
    ic = 'Monotone';
    toning = 'Sepia';
  }

  const hR = fujiToneToRicoh(look.contrastHighlight);
  const sR = fujiToneToRicoh(look.contrastShadow);
  const baseContrast = clampInt((hR + sR) / 2 + contrastBias, -4, 4);
  const remHi = clampInt(hR - baseContrast, -4, 4);
  const remSh = clampInt(sR - baseContrast, -4, 4);

  const saturation = isMono ? 0 : clampInt(look.saturation + satBias, -4, 4);
  const sharpness = clampInt(look.sharpness, -4, 4);
  const clarity = ic === 'Soft Monotone' ? 0 : clampInt((look.clarity * 4) / 5, -4, 4);
  if (ic === 'Soft Monotone' && look.clarity !== 0) {
    notes.push(`Ricoh Soft Monotone does not support Clarity; Fuji clarity (${fmtSigned(look.clarity)}) omitted.`);
  }

  let grain: RecipeV1['look']['grain'] = 'Off';
  if (look.grain !== 'Off') {
    if (!dst.supportsGrain) {
      notes.push(`${dst.label} has no native in-camera grain control; Fuji grain (${look.grain}) omitted.`);
    } else if (look.grain.startsWith('Strong')) {
      grain = 'Strong';
    } else if (look.grain.includes('Large')) {
      grain = 'Medium';
    } else {
      grain = 'Weak';
    }
  }

  let dynamicRange = 'Off';
  if (look.dynamicRange === 'DR400') {
    dynamicRange = 'High';
    notes.push('Fuji DR400 highlight headroom approximated with Ricoh High dynamic range correction.');
  } else if (look.dynamicRange === 'DR200') {
    dynamicRange = 'Medium';
    notes.push('Fuji DR200 approximated with Ricoh Medium dynamic range correction.');
  } else if (look.dynamicRange === 'Auto') {
    dynamicRange = 'Auto';
  }

  if (look.chromeEffect !== 'Off') {
    notes.push(`Fuji Color Chrome Effect (${look.chromeEffect}) has no direct Ricoh equivalent.`);
  }
  if (look.chromeBlue !== 'Off') {
    notes.push(`Fuji Color Chrome FX Blue (${look.chromeBlue}) deepens sky blues independently of skin; no direct Ricoh equivalent.`);
  }

  const wbModeMap: Record<string, string> = {
    Auto: 'Auto',
    'Auto White Priority': 'Auto White Priority',
    'Auto Ambience Priority': 'Auto Warmth Priority',
    Daylight: 'Daylight',
    Shade: 'Shade',
    'Fluorescent 1': 'Fluorescent D',
    'Fluorescent 2': 'Fluorescent N',
    'Fluorescent 3': 'Fluorescent W',
    Incandescent: 'Tungsten',
    Underwater: 'Auto',
    Kelvin: 'Color Temp',
  };
  let nextWbMode = wbModeMap[wb.mode] ?? 'Auto';
  if (wb.mode === 'Underwater') {
    notes.push('Fuji Underwater WB has no Ricoh preset; mapped to Auto.');
  }
  if (!dst.wbModes.includes(nextWbMode)) {
    nextWbMode = 'Auto';
  }

  const shiftProj = fujiToRicohWbShift(wb.shift.a, wb.shift.g);
  notes.push(...shiftProj.notes);

  const translated = RecipeV1Schema.parse({
    schemaVersion: 1,
    id: `recipe-${crypto.randomUUID().slice(0, 8)}`,
    name: `${source.name.replace(/\s*\([^)]*\)\s*$/, '').trim()} (${dst.shortLabel})`.slice(0, 80),
    camera: targetCamera,
    notes: `Translated from ${CAMERAS[source.camera].label}. ${notes.join(' ')}`.trim().slice(0, 400),
    tags: [...new Set([...source.tags.filter((t) => t !== 'starter'), 'translated'])].slice(0, 12),
    look: {
      effect: ic,
      saturation,
      hue: 0,
      highLowKey: 0,
      contrast: baseContrast,
      contrastHighlight: remHi,
      contrastShadow: remSh,
      sharpness,
      shading: 0,
      clarity,
      exposureBias: look.exposureBias,
      grain,
      toning,
      filterEffect: isMono ? look.filterEffect : 'Off',
      chromeEffect: 'Off',
      chromeBlue: 'Off',
      dynamicRange,
    },
    wb: {
      mode: nextWbMode,
      kelvin: nextWbMode === 'Color Temp' ? (wb.kelvin ?? 5600) : null,
      shift: { a: shiftProj.a, g: shiftProj.g },
    },
  });

  const summary = `${ic} · Sat ${fmtSigned(saturation)} · Con ${fmtSigned(baseContrast)} · A/B ${fmtSigned(shiftProj.a)} G/M ${fmtSigned(shiftProj.g)}`;
  return {
    recipe: translated,
    sourceCamera: source.camera,
    targetCamera,
    fidelityNotes: [...new Set(notes)],
    summary,
  };
}

function translateSameFamily(source: RecipeV1, targetCamera: CameraId): TranslationResult {
  const dst = CAMERAS[targetCamera];
  const notes: string[] = [];

  let effect = source.look.effect;
  if (!dst.effects.includes(effect)) {
    if (effect === 'Cinema (Yellow)' || effect === 'Cinema (Green)') {
      effect = 'Negative Film';
      notes.push(`${source.look.effect} is GR IV-only; approximated with Negative Film on ${dst.shortLabel}.`);
    } else if (effect === 'Nostalgic Neg.' || effect === 'REALA ACE') {
      effect = 'Classic Neg.';
      notes.push(`${source.look.effect} is unavailable on ${dst.shortLabel}; mapped to Classic Neg.`);
    } else if (effect === 'ETERNA Bleach Bypass') {
      effect = 'Classic Chrome';
      notes.push(`${source.look.effect} is unavailable on ${dst.shortLabel}; mapped to Classic Chrome.`);
    } else {
      effect = dst.brand === 'ricoh' ? 'Positive Film' : 'Classic Chrome';
      notes.push(`${source.look.effect} mapped to ${effect} on ${dst.shortLabel}.`);
    }
  }

  let grain = source.look.grain;
  if (grain !== 'Off' && (!dst.supportsGrain || !dst.grainOptions.includes(grain))) {
    notes.push(`${dst.label} does not support grain option "${grain}"; grain disabled.`);
    grain = 'Off';
  }

  const wbMode = dst.wbModes.includes(source.wb.mode) ? source.wb.mode : 'Auto';
  if (wbMode !== source.wb.mode) {
    notes.push(`WB mode "${source.wb.mode}" is unavailable on ${dst.shortLabel}; mapped to ${wbMode}.`);
  }

  const translated = RecipeV1Schema.parse({
    ...source,
    id: `recipe-${crypto.randomUUID().slice(0, 8)}`,
    name: `${source.name.replace(/\s*\([^)]*\)\s*$/, '').trim()} (${dst.shortLabel})`.slice(0, 80),
    camera: targetCamera,
    notes: notes.length > 0 ? `Translated from ${CAMERAS[source.camera].label}. ${notes.join(' ')}`.slice(0, 400) : source.notes,
    tags: [...new Set([...source.tags.filter((t) => t !== 'starter'), 'translated'])].slice(0, 12),
    look: {
      ...source.look,
      effect,
      grain,
    },
    wb: {
      ...source.wb,
      mode: wbMode,
    },
  });

  if (notes.length === 0) {
    notes.push(`Direct same-family transfer to ${dst.label} with full parameter parity.`);
  }

  return {
    recipe: translated,
    sourceCamera: source.camera,
    targetCamera,
    fidelityNotes: notes,
    summary: `${effect} on ${dst.shortLabel}`,
  };
}

export function translateRecipe(source: RecipeV1, targetCamera: CameraId): TranslationResult {
  if (source.camera === targetCamera) {
    return {
      recipe: source,
      sourceCamera: source.camera,
      targetCamera,
      fidelityNotes: ['Already targeting this camera body.'],
      summary: `${source.look.effect} (${CAMERAS[targetCamera].shortLabel})`,
    };
  }
  const srcBrand = CAMERAS[source.camera].brand;
  const dstBrand = CAMERAS[targetCamera].brand;

  if (srcBrand === 'ricoh' && dstBrand === 'fujifilm') {
    return translateRicohToFuji(source, targetCamera as 'fuji-x100v' | 'fuji-x');
  }
  if (srcBrand === 'fujifilm' && dstBrand === 'ricoh') {
    return translateFujiToRicoh(source, targetCamera as 'ricoh-gr4' | 'ricoh-gr3');
  }
  return translateSameFamily(source, targetCamera);
}
