import { CAMERAS, type RecipeV1 } from './recipeV1.ts';
import { fujiToRicohWbShift } from './translate.ts';

const DAYLIGHT_MIRED = 1e6 / 5500;
const INDOOR_MIRED = 1e6 / 3400;

const MODE_DAYLIGHT_AB: Readonly<Record<string, number>> = {
  Auto: 0,
  'Multi Auto': 0,
  'Auto White Priority': 0,
  'Auto Warmth Priority': 2.0,
  'Auto Ambience Priority': 2.0,
  Daylight: 0,
  Cloudy: (DAYLIGHT_MIRED - 1e6 / 6500) / 5, // +5.6
  Shade: (DAYLIGHT_MIRED - 1e6 / 7500) / 5, // +9.7
  'Fluorescent D': 1.5,
  'Fluorescent 1': 1.5,
  'Fluorescent N': -2.5,
  'Fluorescent 2': -2.5,
  'Fluorescent W': -7.0,
  'Fluorescent 3': -7.0,
  'Fluorescent L': -14.0,
  Tungsten: -18.0,
  Incandescent: -18.0,
  CTE: 4.0,
  Manual: 0,
  Underwater: -4.0,
};

const MODE_INDOOR_AB: Readonly<Record<string, number>> = {
  'Auto White Priority': 0,
  Tungsten: 0,
  Incandescent: 0,
  'Fluorescent L': 0.5,
  'Fluorescent W': 2.5,
  'Fluorescent 3': 2.5,
  Auto: 4.5,
  'Multi Auto': 4.5,
  'Fluorescent N': 4.0,
  'Fluorescent 2': 4.0,
  'Fluorescent D': 6.5,
  'Fluorescent 1': 6.5,
  'Auto Warmth Priority': 8.5,
  'Auto Ambience Priority': 8.5,
  Daylight: 8.0,
  Cloudy: 10.5,
  Shade: 12.5,
  CTE: 11.5,
  Manual: 0,
  Underwater: 2.0,
};

const STYLIZED_CONTROLS: Readonly<Record<string, readonly [number, string]>> = {
  'Cinema (Yellow)': [-16, 'Cinema (Yellow) adds a strong yellow-amber cast'],
  'Cinema (Green)': [-18, 'Cinema (Green) pushes shadows and midtones green'],
  'Cross Processing': [-24, 'Cross Processing strongly shifts hues and skin tones'],
  Retro: [-14, 'Retro adds a faded warm-amber vintage tint'],
  'Bleach Bypass': [-12, 'Bleach Bypass desaturates and hardens skin contrast'],
  'ETERNA Bleach Bypass': [-12, 'Bleach Bypass desaturates and hardens skin contrast'],
  'HDR Tone': [-20, 'HDR Tone exaggerates local micro-contrast on faces'],
  Vivid: [-7, 'Vivid pushes red/yellow chroma aggressively'],
  'Velvia/Vivid': [-7, 'Velvia pushes red/yellow chroma aggressively'],
};

const MONOCHROME_EFFECTS = new Set([
  'Monotone',
  'Soft Monotone',
  'Hard Monotone',
  'Hi-Contrast B&W',
  'ACROS',
  'Monochrome',
  'Sepia',
]);

export interface MetricScore {
  readonly name: string;
  readonly score: number;
  readonly reasons: readonly string[];
}

export interface FujiEquivalence {
  readonly simulation: string;
  readonly confidence: number;
  readonly reason: string;
  readonly fujiHint: string;
}

export interface RecipeScore {
  readonly isMono: boolean;
  readonly effAbDaylight: number;
  readonly effAbIndoor: number;
  readonly daylightSkin: MetricScore;
  readonly indoorSkin: MetricScore;
  readonly blueSky: MetricScore;
  readonly versatility: MetricScore;
  readonly fujiEquivalence: FujiEquivalence;
  readonly warnings: readonly string[];
}

function clampScore(value: number, low = 0, high = 100): number {
  return Math.round(Math.max(low, Math.min(high, value)) * 10) / 10;
}

function fmtSigned(n: number, decimals = 0): string {
  const txt = decimals > 0 ? n.toFixed(decimals) : `${Math.round(n)}`;
  return n >= 0 ? `+${txt}` : txt;
}

function effectiveShiftRicohAxes(recipe: RecipeV1): { readonly ab: number; readonly gm: number } {
  const cam = CAMERAS[recipe.camera];
  if (cam.brand === 'ricoh') {
    return { ab: recipe.wb.shift.a, gm: recipe.wb.shift.g };
  }
  const projected = fujiToRicohWbShift(recipe.wb.shift.a, recipe.wb.shift.g);
  return { ab: projected.a, gm: projected.g };
}

export function effectiveAbDaylight(recipe: RecipeV1): number {
  const { ab } = effectiveShiftRicohAxes(recipe);
  let modeAb: number;
  if ((recipe.wb.mode === 'Color Temp' || recipe.wb.mode === 'Kelvin') && recipe.wb.kelvin) {
    modeAb = Math.max(-20, Math.min(20, (DAYLIGHT_MIRED - 1e6 / recipe.wb.kelvin) / 5));
  } else {
    modeAb = MODE_DAYLIGHT_AB[recipe.wb.mode] ?? 0;
  }
  return Math.round((modeAb + ab) * 100) / 100;
}

export function effectiveAbIndoor(recipe: RecipeV1): number {
  const { ab } = effectiveShiftRicohAxes(recipe);
  let modeAb: number;
  if ((recipe.wb.mode === 'Color Temp' || recipe.wb.mode === 'Kelvin') && recipe.wb.kelvin) {
    modeAb = Math.max(-10, Math.min(13, (INDOOR_MIRED - 1e6 / recipe.wb.kelvin) / 10));
  } else {
    modeAb = MODE_INDOOR_AB[recipe.wb.mode] ?? 0;
  }
  return Math.round((modeAb + ab) * 100) / 100;
}

function scoreDaylightSkin(recipe: RecipeV1, effDay: number): MetricScore {
  const ic = recipe.look.effect;
  const mono = MONOCHROME_EFFECTS.has(ic);
  const { ab, gm } = effectiveShiftRicohAxes(recipe);
  const { saturation: sat, hue, contrast, contrastHighlight: hl, sharpness: sharp, clarity } = recipe.look;
  const reasons: string[] = [];

  if (mono) {
    let score = 66;
    reasons.push(`${ic}: monochrome avoids skin color casts (scored on tonal smoothness)`);
    if (clarity >= 3) {
      const pen = 5 * (clarity - 2);
      score -= pen;
      reasons.push(`harsh clarity (${fmtSigned(clarity)}) accentuates skin texture (-${pen})`);
    }
    if (contrast >= 3) {
      const pen = 3.5 * (contrast - 2);
      score -= pen;
      reasons.push(`hard contrast (${fmtSigned(contrast)}) deepens facial shadows (-${pen.toFixed(1)})`);
    }
    if (hl <= -1) {
      score += 4;
      reasons.push(`soft highlight rolloff (${fmtSigned(hl)}) protects lit skin (+4)`);
    }
    return { name: 'daylightSkin', score: clampScore(score), reasons };
  }

  let score = 74;

  if (ic === 'Negative Film' || ic === 'ASTIA/Soft' || ic === 'PRO Neg. Std' || ic === 'PRO Neg. Hi') {
    score += 5;
    reasons.push(`${ic} gives smooth, forgiving daylight skin transitions (+5)`);
  } else if (ic === 'Standard' || ic === 'PROVIA/Standard' || ic === 'REALA ACE') {
    score += 4;
    reasons.push(`${ic} renders clean, natural daylight skin (+4)`);
  } else if (ic === 'Positive Film' || ic === 'Classic Chrome' || ic === 'Classic Neg.' || ic === 'Nostalgic Neg.') {
    score += 1;
    reasons.push(`${ic} keeps daylight skin balanced when WB stays restrained (+1)`);
  } else if (ic in STYLIZED_CONTROLS) {
    const [delta, msg] = STYLIZED_CONTROLS[ic];
    score += delta;
    reasons.push(`${msg} (${fmtSigned(delta)})`);
  }

  if (ab > 5) {
    const pen = Math.min(34, 3.2 * (ab - 5) + 0.15 * (ab - 5) ** 2);
    score -= pen;
    reasons.push(`heavy amber shift (A${ab}) pushes daylight skin orange-yellow (-${pen.toFixed(1)})`);
  } else if (ab >= 3) {
    const pen = 1.8 * (ab - 2);
    score -= pen;
    reasons.push(`moderate amber shift (A${ab}) warms skin slightly (-${pen.toFixed(1)})`);
  } else if (ab < -7) {
    const pen = 2.2 * (Math.abs(ab) - 7);
    score -= pen;
    reasons.push(`strong blue shift (B${Math.abs(ab)}) drains natural skin warmth (-${pen.toFixed(1)})`);
  } else if (ab >= -2 && ab <= 2) {
    score += 3;
    reasons.push(`clean daylight A/B shift (${fmtSigned(ab)}) keeps skin neutral (+3)`);
  }

  if (effDay > 5.5 && effDay > ab + 1.0) {
    const pen = Math.min(20, 2.4 * (effDay - 5.5));
    score -= pen;
    reasons.push(`net daylight warmth (${fmtSigned(effDay, 1)} AB eq via ${recipe.wb.mode}) warms skin (-${pen.toFixed(1)})`);
  } else if (effDay < -7.5) {
    const pen = Math.min(16, 2.0 * (Math.abs(effDay) - 7.5));
    score -= pen;
    reasons.push(`cold net daylight WB (${fmtSigned(effDay, 1)} AB eq via ${recipe.wb.mode}) chills skin (-${pen.toFixed(1)})`);
  }

  if (gm < -4) {
    const pen = Math.min(28, 3.2 * (Math.abs(gm) - 4) + 0.12 * (Math.abs(gm) - 4) ** 2);
    score -= pen;
    reasons.push(`green WB shift (G${Math.abs(gm)}) makes skin look sallow (-${pen.toFixed(1)})`);
  } else if (gm <= -2) {
    const pen = 1.8 * (Math.abs(gm) - 1);
    score -= pen;
    reasons.push(`slight green shift (G${Math.abs(gm)}) leans skin sallow (-${pen.toFixed(1)})`);
  } else if (gm >= 0 && gm <= 2) {
    const bonus = gm === 1 ? 3.5 : 2.5;
    score += bonus;
    reasons.push(`neutral-to-rosy G/M (${fmtSigned(gm)}) flatters natural skin (+${bonus.toFixed(1)})`);
  } else if (gm >= 5) {
    const pen = Math.min(16, 2.4 * (gm - 4));
    score -= pen;
    reasons.push(`strong magenta shift (M${gm}) flushes faces overly pink (-${pen.toFixed(1)})`);
  }

  if (clarity >= 3) {
    const pen = 5.5 * (clarity - 2);
    score -= pen;
    reasons.push(`harsh clarity (${fmtSigned(clarity)}) emphasizes skin texture (-${pen.toFixed(1)})`);
    if (sharp >= 1) {
      const combo = 3.5 * sharp;
      score -= combo;
      reasons.push(`high sharpness (${fmtSigned(sharp)}) + clarity adds facial grit (-${combo.toFixed(1)})`);
    }
  } else if (clarity === 2 && sharp >= 1) {
    score -= 4;
    reasons.push(`clarity +2 + sharpness ${fmtSigned(sharp)} looks crunchy on faces (-4)`);
  } else if (clarity >= -2 && clarity <= 0 && sharp <= 0) {
    const bonus = clarity <= -1 && sharp <= -1 ? 4.5 : 3.0;
    score += bonus;
    reasons.push(`gentle clarity (${fmtSigned(clarity)}) and sharpness (${fmtSigned(sharp)}) flatter skin (+${bonus.toFixed(1)})`);
  } else if (clarity <= -3) {
    score += 2;
    reasons.push(`soft clarity (${fmtSigned(clarity)}) smooths skin (+2)`);
  }

  if (hue <= -2) {
    const pen = 4 * Math.abs(hue);
    score -= pen;
    reasons.push(`negative hue (${fmtSigned(hue)}) rotates skin tones yellowish (-${pen})`);
  } else if (hue === -1) {
    score -= 2.5;
    reasons.push('slight negative hue (-1) nudges skin subtly yellow (-2.5)');
  } else if (hue >= 3) {
    const pen = 3 * (hue - 2);
    score -= pen;
    reasons.push(`high positive hue (${fmtSigned(hue)}) shifts skin magenta-red (-${pen})`);
  }

  if (sat >= 3) {
    const pen = 3.5 * (sat - 2);
    score -= pen;
    reasons.push(`high saturation (${fmtSigned(sat)}) amplifies skin color casts (-${pen.toFixed(1)})`);
  } else if (sat >= -1 && sat <= 1) {
    score += 2;
    reasons.push(`restrained saturation (${fmtSigned(sat)}) keeps skin tones clean (+2)`);
  }

  if (hl <= -1) {
    const bonus = Math.min(4.5, 1.5 * Math.abs(hl));
    score += bonus;
    reasons.push(`soft highlight rolloff (${fmtSigned(hl)}) prevents cheek clipping (+${bonus.toFixed(1)})`);
  } else if (hl >= 2) {
    const pen = 3 * (hl - 1);
    score -= pen;
    reasons.push(`hard highlights (${fmtSigned(hl)}) risk clipping lit skin (-${pen})`);
  }

  return { name: 'daylightSkin', score: clampScore(score), reasons };
}

function scoreIndoorSkin(recipe: RecipeV1, effIn: number): MetricScore {
  const ic = recipe.look.effect;
  const mono = MONOCHROME_EFFECTS.has(ic);
  const { ab, gm } = effectiveShiftRicohAxes(recipe);
  const { saturation: sat, hue, contrast, contrastHighlight: hl, sharpness: sharp, clarity, grain } = recipe.look;
  const reasons: string[] = [];

  if (mono) {
    let score = 62;
    reasons.push(`${ic}: monochrome avoids tungsten color casts (scored on high-ISO smoothness)`);
    if (clarity >= 2 || contrast >= 3) {
      const pen = Math.max(0, clarity - 1) * 3.5 + Math.max(0, contrast - 2) * 3.5;
      score -= pen;
      reasons.push(`high contrast/clarity magnifies indoor high-ISO grain (-${pen.toFixed(1)})`);
    }
    return { name: 'indoorSkin', score: clampScore(score), reasons };
  }

  let score = 70;
  const mode = recipe.wb.mode;

  if (mode === 'Auto White Priority') {
    score += 11;
    reasons.push('Auto White Priority neutralizes warm indoor tungsten cleanly (+11)');
  } else if (mode === 'Tungsten' || mode === 'Incandescent') {
    score += 8;
    reasons.push(`${mode} WB matches warm indoor bulbs (+8)`);
  } else if (mode === 'Auto' || mode === 'Multi Auto') {
    if (ab >= 6) {
      reasons.push(`Auto WB retains tungsten ambience that stacks with A${ab} — indoor orange skin trap`);
    } else if (ab >= 3) {
      score -= 4;
      reasons.push(`Auto WB leaves tungsten warmth compounding with A${ab} (-4)`);
    } else {
      score += 1;
      reasons.push('Auto WB tracks indoor light with mild residual warmth (+1)');
    }
  } else if (mode === 'Auto Warmth Priority' || mode === 'Auto Ambience Priority' || mode === 'CTE') {
    score -= 14;
    reasons.push(`${mode} intentionally exaggerates warm tungsten indoors (-14)`);
  } else if (mode === 'Daylight' || mode === 'Cloudy' || mode === 'Shade') {
    const pen = mode === 'Daylight' ? 10 : 13;
    score -= pen;
    reasons.push(`fixed ${mode} WB runs warm under tungsten lamps (-${pen})`);
  } else if ((mode === 'Color Temp' || mode === 'Kelvin') && recipe.wb.kelvin) {
    if (recipe.wb.kelvin >= 5200) {
      const pen = Math.min(13, 4 + (recipe.wb.kelvin - 5000) / 220);
      score -= pen;
      reasons.push(`fixed ${recipe.wb.kelvin}K WB runs warm under 3000K indoor lighting (-${pen.toFixed(1)})`);
    } else if (recipe.wb.kelvin >= 2900 && recipe.wb.kelvin <= 3800) {
      score += 6;
      reasons.push(`${recipe.wb.kelvin}K balances warm tungsten directly (+6)`);
    }
  } else if (mode.startsWith('Fluorescent')) {
    score += 2;
    reasons.push(`${mode} cools warm indoor ambient light (+2)`);
  }

  if (ab >= 5) {
    const bakePen = Math.min(30, 2.4 * (ab - 4));
    score -= bakePen;
    reasons.push(`baked-in amber shift (A${ab}) stacks under tungsten bulbs (-${bakePen.toFixed(1)})`);
  }

  if (effIn > 5) {
    const excess = effIn - 5;
    const pen = Math.min(36, 2.3 * excess + 0.05 * excess * excess);
    score -= pen;
    reasons.push(`excessive net indoor warmth (${fmtSigned(effIn, 1)} AB eq) pushes faces orange under tungsten (-${pen.toFixed(1)})`);
  } else if (effIn >= -2 && effIn <= 3) {
    score += 5;
    reasons.push(`controlled net indoor warmth (${fmtSigned(effIn, 1)} AB eq) keeps tungsten skin clean (+5)`);
  } else if (effIn < -5) {
    const pen = Math.min(14, 2 * (Math.abs(effIn) - 5));
    score -= pen;
    reasons.push(`over-cooled indoor WB (${fmtSigned(effIn, 1)} AB eq) chills faces bluish (-${pen.toFixed(1)})`);
  }

  if (gm < -3) {
    const pen = Math.min(20, 2.6 * (Math.abs(gm) - 3));
    score -= pen;
    reasons.push(`green shift (G${Math.abs(gm)}) creates sickly indoor LED shadows (-${pen.toFixed(1)})`);
  } else if (gm >= 0 && gm <= 2) {
    const bonus = gm === 1 ? 3 : 2;
    score += bonus;
    reasons.push(`clean G/M (${fmtSigned(gm)}) resists green indoor LED spikes (+${bonus})`);
  } else if (gm >= 5) {
    const pen = 2 * (gm - 4);
    score -= pen;
    reasons.push(`heavy magenta shift (M${gm}) flushes indoor faces (-${pen})`);
  }

  if (clarity >= 2) {
    const pen = 4.5 * (clarity - 1);
    score -= pen;
    reasons.push(`high clarity (${fmtSigned(clarity)}) amplifies high-ISO indoor skin noise (-${pen.toFixed(1)})`);
  } else if (clarity <= -1) {
    score += 3.5;
    reasons.push(`soft clarity (${fmtSigned(clarity)}) keeps high-ISO indoor faces smooth (+3.5)`);
  } else if (clarity === 0) {
    score += 1.5;
    reasons.push('neutral clarity (0) avoids indoor texture harshness (+1.5)');
  }

  if (contrast >= 3) {
    const pen = 4 * (contrast - 2);
    score -= pen;
    reasons.push(`hard contrast (${fmtSigned(contrast)}) crushes indoor shadows (-${pen})`);
  }
  if (sharp >= 1) {
    const pen = 2.5 * sharp;
    score -= pen;
    reasons.push(`positive sharpness (${fmtSigned(sharp)}) accentuates high-ISO noise (-${pen.toFixed(1)})`);
  } else if (sharp <= -1) {
    score += 2;
    reasons.push(`soft sharpness (${fmtSigned(sharp)}) smooths indoor skin texture (+2)`);
  }

  if (hue <= -2) {
    const pen = 3.5 * Math.abs(hue);
    score -= pen;
    reasons.push(`negative hue (${fmtSigned(hue)}) deepens tungsten yellow-orange (-${pen.toFixed(1)})`);
  }
  if (sat >= 3) {
    const pen = 3.5 * (sat - 2);
    score -= pen;
    reasons.push(`high saturation (${fmtSigned(sat)}) exaggerates indoor orange casts (-${pen.toFixed(1)})`);
  }
  if (hl <= -2) {
    score += 3;
    reasons.push(`soft highlights (${fmtSigned(hl)}) tame indoor bulb glare (+3)`);
  }
  if (grain.startsWith('Strong')) {
    score -= 3.5;
    reasons.push('heavy grain stacks with high-ISO indoor noise (-3.5)');
  }

  if (ic in STYLIZED_CONTROLS) {
    const [delta, msg] = STYLIZED_CONTROLS[ic];
    score += delta * 0.65;
    reasons.push(`${msg} (${(delta * 0.65).toFixed(1)})`);
  }

  return { name: 'indoorSkin', score: clampScore(score), reasons };
}

function scoreBlueSky(recipe: RecipeV1, effDay: number): MetricScore {
  const ic = recipe.look.effect;
  const mono = MONOCHROME_EFFECTS.has(ic);
  const { ab, gm } = effectiveShiftRicohAxes(recipe);
  const { saturation: sat, hue, highLowKey: key, contrast, contrastHighlight: hl, chromeBlue } = recipe.look;
  const reasons: string[] = [];

  if (mono) {
    return { name: 'blueSky', score: 5, reasons: [`${ic}: monochrome has no blue sky chroma`] };
  }

  let score = 54;

  if (ic === 'Positive Film' || ic === 'Classic Chrome') {
    score += 17;
    reasons.push(`${ic} delivers deep slide/documentary sky blues (+17)`);
  } else if (ic === 'Vivid' || ic === 'Velvia/Vivid') {
    score += 10;
    reasons.push(`${ic} produces punchy saturated sky blues (+10)`);
  } else if (ic === 'Standard' || ic === 'PROVIA/Standard' || ic === 'REALA ACE') {
    score += 6;
    reasons.push(`${ic} renders clean, natural sky blue (+6)`);
  } else if (ic === 'Negative Film' || ic === 'PRO Neg. Std' || ic === 'PRO Neg. Hi') {
    score -= 4;
    reasons.push(`${ic} renders softer, paler pastel skies (-4)`);
  } else if (ic === 'Cinema (Yellow)' || ic === 'Retro') {
    score -= 20;
    reasons.push(`${ic} warms and muddies blue skies toward yellow-teal (-20)`);
  } else if (ic === 'Cinema (Green)' || ic === 'Cross Processing' || ic === 'Bleach Bypass' || ic === 'ETERNA Bleach Bypass') {
    score -= 16;
    reasons.push(`${ic} shifts or desaturates natural sky blues (-16)`);
  } else if (ic === 'HDR Tone') {
    score -= 8;
    reasons.push('HDR Tone can halo smooth sky gradients (-8)');
  }

  if (chromeBlue === 'Strong') {
    score += 8;
    reasons.push('Color Chrome FX Blue (Strong) deepens sky luminance (+8)');
  } else if (chromeBlue === 'Weak') {
    score += 4;
    reasons.push('Color Chrome FX Blue (Weak) enriches sky density (+4)');
  }

  if (ab >= 6) {
    const pen = Math.min(34, 3.6 * (ab - 5) + 0.18 * (ab - 5) ** 2);
    score -= pen;
    reasons.push(`heavy amber shift (A${ab}) washes blue skies toward cyan/beige (-${pen.toFixed(1)})`);
  } else if (effDay >= -6 && effDay <= -1) {
    score += 10;
    reasons.push(`cool-leaning daylight WB (${fmtSigned(effDay, 1)} AB eq) deepens cobalt blue sky (+10)`);
  } else if (effDay > -1 && effDay <= 1.5) {
    score += 7;
    reasons.push(`neutral daylight WB (${fmtSigned(effDay, 1)} AB eq) preserves clean sky blue (+7)`);
  } else if (effDay > 1.5 && effDay <= 5) {
    score += 1.5;
    reasons.push(`mildly warm daylight WB (${fmtSigned(effDay, 1)} AB eq) keeps moderate sky blue (+1.5)`);
  } else if (effDay > 5) {
    const pen = Math.min(26, 3.2 * (effDay - 5));
    score -= pen;
    reasons.push(`warm net daylight WB (${fmtSigned(effDay, 1)} AB eq) washes out sky blue (-${pen.toFixed(1)})`);
  } else if (effDay < -9) {
    const pen = Math.min(12, 1.6 * (Math.abs(effDay) - 9));
    score -= pen;
    reasons.push(`extreme cold WB (${fmtSigned(effDay, 1)} AB eq) pushes sky electric blue (-${pen.toFixed(1)})`);
  }

  if (gm <= -5) {
    const pen = Math.min(18, 2.2 * (Math.abs(gm) - 4));
    score -= pen;
    reasons.push(`strong green shift (G${Math.abs(gm)}) drifts sky toward cyan-green (-${pen.toFixed(1)})`);
  } else if (gm >= -1 && gm <= 2) {
    score += 2;
    reasons.push(`clean G/M (${fmtSigned(gm)}) keeps sky blue pure (+2)`);
  }

  if (hl <= -1) {
    const bonus = Math.min(9, 2.5 * Math.abs(hl));
    score += bonus;
    reasons.push(`highlight rolloff (${fmtSigned(hl)}) holds sky detail and blue density (+${bonus.toFixed(1)})`);
  } else if (hl >= 2) {
    const pen = 3.5 * (hl - 1);
    score -= pen;
    reasons.push(`hard highlights (${fmtSigned(hl)}) risk clipping bright sky (-${pen.toFixed(1)})`);
  }

  if (key >= 3) {
    const pen = 4 * (key - 2);
    score -= pen;
    reasons.push(`high key (${fmtSigned(key)}) lifts sky luminance pale (-${pen})`);
  }

  if (sat >= 0 && sat <= 3) {
    const bonus = 1.5 + sat * 1.2;
    score += bonus;
    reasons.push(`balanced-to-rich saturation (${fmtSigned(sat)}) gives sky depth (+${bonus.toFixed(1)})`);
  } else if (sat === 4) {
    score += 2.5;
    reasons.push('max saturation (+4) pops skies (watch blue channel clipping) (+2.5)');
  } else if (sat <= -2) {
    const pen = 4.5 * Math.abs(sat + 1);
    score -= pen;
    reasons.push(`low saturation (${fmtSigned(sat)}) mutes blue skies toward grey (-${pen.toFixed(1)})`);
  }

  if (contrast >= 1 && contrast <= 3) {
    score += 3;
    reasons.push(`crisp contrast (${fmtSigned(contrast)}) deepens sky-vs-cloud separation (+3)`);
  } else if (contrast <= -2) {
    score -= 4;
    reasons.push(`flat contrast (${fmtSigned(contrast)}) reduces sky punch (-4)`);
  }

  if (hue <= -3) {
    const pen = 2.5 * (Math.abs(hue) - 2);
    score -= pen;
    reasons.push(`strong negative hue (${fmtSigned(hue)}) shifts sky teal (-${pen.toFixed(1)})`);
  } else if (hue >= 1 && hue <= 3) {
    score += 2.5;
    reasons.push(`positive hue (${fmtSigned(hue)}) shifts sky cobalt (+2.5)`);
  }

  return { name: 'blueSky', score: clampScore(score), reasons };
}

export function mapFujiSimulationEquivalence(recipe: RecipeV1): FujiEquivalence {
  const cam = CAMERAS[recipe.camera];
  if (cam.brand === 'fujifilm') {
    const sim = recipe.look.effect;
    return {
      simulation: sim,
      confidence: 1.0,
      reason: `Native ${cam.label} film simulation.`,
      fujiHint: `${sim} · Color ${fmtSigned(recipe.look.saturation)} · R${fmtSigned(recipe.wb.shift.a)}/B${fmtSigned(recipe.wb.shift.g)}`,
    };
  }

  const ic = recipe.look.effect;
  const effDay = effectiveAbDaylight(recipe);
  const gm = recipe.wb.shift.g;
  const { saturation: sat, hue, contrast, contrastHighlight: hl, contrastShadow: sh, clarity, grain } = recipe.look;

  const fujiH = Math.round(Math.max(-2, Math.min(4, hl * 0.5)) * 10) / 10;
  const fujiS = Math.round(Math.max(-2, Math.min(4, (contrast + sh) * 0.4)) * 10) / 10;
  const fujiC = Math.max(-4, Math.min(4, Math.round(sat)));
  const fujiR = Math.max(-9, Math.min(9, Math.round(effDay * 0.5)));
  const fujiB = Math.max(-9, Math.min(9, Math.round(-effDay * 0.55 - gm * 0.2)));
  const hint = `H ${fmtSigned(fujiH, 1)}, S ${fmtSigned(fujiS, 1)}, Color ${fmtSigned(fujiC)}, WB R${fmtSigned(fujiR)}/B${fmtSigned(fujiB)}`;

  if (MONOCHROME_EFFECTS.has(ic)) {
    const filterNote = contrast >= 2 || ic === 'Hi-Contrast B&W' ? 'ACROS+R' : 'ACROS';
    return {
      simulation: 'ACROS',
      confidence: 0.96,
      reason: `${ic} monochrome with contrast ${fmtSigned(contrast)}, shadow ${fmtSigned(sh)}${grain !== 'Off' ? ', grain on' : ''} maps directly to Fujifilm ${filterNote}.`,
      fujiHint: `${filterNote}, H ${fmtSigned(fujiH, 1)}, S ${fmtSigned(fujiS, 1)}`,
    };
  }

  const dist = (
    tSat: number,
    tCon: number,
    tWarm: number,
    tGm: number,
    tHl: number,
    tCl: number,
    bonus = 0,
  ): number => {
    const d =
      ((sat - tSat) / 2.2) ** 2 +
      ((contrast - tCon) / 2.2) ** 2 +
      ((effDay - tWarm) / 5.5) ** 2 +
      ((gm - tGm) / 6.0) ** 2 +
      ((hl - tHl) / 3.0) ** 2 +
      ((clarity - tCl) / 3.0) ** 2;
    return Math.sqrt(d) - bonus;
  };

  const candidates: readonly (readonly [string, number, string])[] = [
    [
      'Velvia/Vivid',
      dist(3.0, 2.0, -0.5, 0.0, -0.5, 1.0, (ic === 'Positive Film' || ic === 'Vivid') && sat >= 2 ? 0.55 : -0.4),
      `Punchy ${ic} saturation (${fmtSigned(sat)}) and crisp contrast (${fmtSigned(contrast)}) with rich slide blues.`,
    ],
    [
      'Classic Chrome',
      dist(-1.0, 1.2, -1.5, -1.5, -2.0, 0.0, (ic === 'Positive Film' || ic === 'Bleach Bypass' || ic === 'Standard') && sat <= 1 && effDay <= 2.5 ? 0.5 : 0),
      `Restrained chroma (${fmtSigned(sat)}), controlled highlights (${fmtSigned(hl)}), and documentary contrast (${fmtSigned(contrast)}).`,
    ],
    [
      'Classic Neg.',
      dist(
        1.5, 2.8, 1.0, -4.0, -2.0, 1.0,
        (ic === 'Positive Film' && contrast >= 3 && (hue <= -2 || gm <= -3)) ||
          ((ic === 'Negative Film' || ic === 'Cinema (Green)') && contrast >= 2 && gm <= -3) ||
          ic === 'Cross Processing'
          ? 0.65
          : 0,
      ),
      `Snappy S-curve contrast (${fmtSigned(contrast)}) with shifted hue/tint (hue ${fmtSigned(hue)}, G/M ${fmtSigned(gm)}).`,
    ],
    [
      'Nostalgic Neg.',
      dist(1.5, 0.5, 8.5, -2.0, -2.0, -1.0, effDay >= 5.5 || ic === 'Retro' || ic === 'Cinema (Yellow)' ? 0.7 : -0.35),
      `Warm amber bias (${fmtSigned(effDay, 1)} AB eq) with golden highlight rolloff (${fmtSigned(hl)}).`,
    ],
    [
      'ASTIA/Soft',
      dist(0.5, -1.2, 1.5, 0.5, -2.0, -1.5, (ic === 'Negative Film' || ic === 'Standard' || ic === 'Positive Film') && contrast <= 0 && clarity <= 0 ? 0.45 : 0),
      `Gentle contrast (${fmtSigned(contrast)}), soft clarity (${fmtSigned(clarity)}), and flattering skin rolloff.`,
    ],
    [
      'PROVIA/Standard',
      dist(0.8, 0.5, 0.5, 0.0, -0.5, 0.5, (ic === 'Standard' || ic === 'Positive Film') && Math.abs(effDay) <= 3 && Math.abs(gm) <= 2 ? 0.35 : 0),
      `Balanced ${ic} color (${fmtSigned(sat)}) and moderate contrast (${fmtSigned(contrast)}) near neutral WB.`,
    ],
    [
      'REALA ACE',
      dist(
        0.0, 0.8, -1.0, 0.0, -1.5, 0.0,
        (ic === 'Standard' || ic === 'Positive Film' || ic === 'Negative Film') &&
          Math.abs(effDay) <= 2.5 &&
          Math.abs(gm) <= 2 &&
          sat >= -1 &&
          sat <= 1 &&
          contrast >= -1 &&
          contrast <= 2
          ? 0.5
          : ic === 'Cinema (Green)' || ic === 'Cinema (Yellow)' || ic === 'Cross Processing' || ic === 'Retro'
            ? -0.35
            : 0,
      ),
      `Faithful neutral-to-cool color (${fmtSigned(effDay, 1)} AB eq) with clean contrast (${fmtSigned(contrast)}) and protected highlights.`,
    ],
    [
      'PRO Neg. Hi',
      dist(-1.5, 1.5, -2.0, 0.0, -0.5, 0.0, (ic === 'Negative Film' || ic === 'Standard') && sat <= -1 && contrast >= 1 && effDay <= 1.5 ? 0.5 : 0),
      `Restrained saturation (${fmtSigned(sat)}) with firmer portrait shadow contrast (${fmtSigned(contrast)}).`,
    ],
    [
      'ETERNA/Cinema',
      dist(-2.0, -2.5, -1.5, -3.5, -1.0, -2.0, (contrast <= -2 && sat <= -1) || ((ic === 'Cinema (Green)' || ic === 'Bleach Bypass') && contrast <= 1) ? 0.75 : -0.3),
      `Flat cinematic contrast (${fmtSigned(contrast)}), muted chroma (${fmtSigned(sat)}), and soft micro-contrast.`,
    ],
  ];

  const sorted = [...candidates].sort((a, b) => a[1] - b[1]);
  const [bestSim, bestDist, bestReason] = sorted[0];
  const confidence = Math.round(Math.max(0.45, Math.min(0.95, 1 - Math.max(0, bestDist) * 0.22)) * 100) / 100;

  return {
    simulation: bestSim,
    confidence,
    reason: bestReason,
    fujiHint: `${bestSim}: ${hint}`,
  };
}

export function scoreRecipe(recipe: RecipeV1): RecipeScore {
  const isMono = MONOCHROME_EFFECTS.has(recipe.look.effect);
  const effDay = effectiveAbDaylight(recipe);
  const effIn = effectiveAbIndoor(recipe);

  const daylightSkin = scoreDaylightSkin(recipe, effDay);
  const indoorSkin = scoreIndoorSkin(recipe, effIn);
  const blueSky = scoreBlueSky(recipe, effDay);
  const fujiEquivalence = mapFujiSimulationEquivalence(recipe);

  const versatilityReasons: string[] = [];
  let versatilityScore: number;
  if (isMono) {
    versatilityScore = clampScore(0.55 * daylightSkin.score + 0.45 * indoorSkin.score);
    versatilityReasons.push('Monochrome versatility blends daylight and high-ISO indoor tonal smoothness.');
  } else {
    const core = 0.34 * daylightSkin.score + 0.32 * indoorSkin.score + 0.34 * blueSky.score;
    const floorMetric = Math.min(daylightSkin.score, indoorSkin.score, blueSky.score);
    versatilityScore = core;
    versatilityReasons.push(
      `Balanced blend: Daylight Skin ${Math.round(daylightSkin.score)}, Indoor Skin ${Math.round(indoorSkin.score)}, Blue Sky ${Math.round(blueSky.score)}.`,
    );
    if (floorMetric >= 75) {
      versatilityScore += 3;
      versatilityReasons.push(`Strong across all lighting regimes (lowest metric ${Math.round(floorMetric)}/100).`);
    } else if (floorMetric < 40) {
      versatilityScore -= 5;
      versatilityReasons.push(`Narrower versatility (lowest metric ${Math.round(floorMetric)}/100).`);
    }
    versatilityScore = clampScore(versatilityScore);
  }

  const warnings: string[] = [];
  if (!isMono) {
    if (indoorSkin.score < 40) {
      warnings.push(
        `INDOOR SKIN TRAP (${Math.round(indoorSkin.score)}/100): ${recipe.wb.mode} (${fmtSigned(effIn, 1)} AB eq) pushes skin orange under tungsten.`,
      );
    }
    if (daylightSkin.score < 45) {
      warnings.push(`DAYLIGHT SKIN RISK (${Math.round(daylightSkin.score)}/100): heavy color cast or harsh facial micro-contrast.`);
    }
    if (blueSky.score < 40) {
      warnings.push(`WASHED SKY (${Math.round(blueSky.score)}/100): amber/green shift or flat rolloff dulls blue skies.`);
    }
    if (recipe.look.clarity >= 3 && recipe.look.contrast >= 3) {
      warnings.push('HIGH-ISO GRIT: clarity >= +3 with contrast >= +3 amplifies high-ISO indoor noise.');
    }
  }

  return {
    isMono,
    effAbDaylight: effDay,
    effAbIndoor: effIn,
    daylightSkin,
    indoorSkin,
    blueSky,
    versatility: { name: 'versatility', score: versatilityScore, reasons: versatilityReasons },
    fujiEquivalence,
    warnings,
  };
}
