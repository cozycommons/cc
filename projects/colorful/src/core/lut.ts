import { fingerprintRecipe, type RecipeV1 } from './recipeV1.ts';

export type RgbTriplet = readonly [number, number, number];

export interface SyntheticImageBuffer {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const clamped = clamp01(c);
  return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

interface EffectProfile {
  readonly monochrome: boolean;
  readonly satScale: number;
  readonly contrastBoost: number;
  readonly lift: RgbTriplet;
  readonly gain: RgbTriplet;
  readonly matrix: readonly [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
}

const IDENTITY_MATRIX: EffectProfile['matrix'] = [
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
];

function getEffectProfile(effect: string): EffectProfile {
  switch (effect) {
    case 'Positive Film':
      return {
        monochrome: false,
        satScale: 1.12,
        contrastBoost: 0.16,
        lift: [-0.008, -0.004, 0.004],
        gain: [1.03, 1.01, 0.99],
        matrix: [
          1.05, -0.03, -0.02,
          -0.02, 1.04, -0.02,
          -0.02, -0.01, 1.03,
        ],
      };
    case 'Negative Film':
      return {
        monochrome: false,
        satScale: 0.92,
        contrastBoost: -0.08,
        lift: [0.014, 0.016, 0.018],
        gain: [1.01, 1.0, 0.97],
        matrix: [
          0.98, 0.04, -0.02,
          0.01, 0.98, 0.01,
          -0.01, 0.04, 0.97,
        ],
      };
    case 'Classic Chrome':
      return {
        monochrome: false,
        satScale: 0.82,
        contrastBoost: 0.14,
        lift: [-0.005, 0.002, 0.008],
        gain: [1.01, 1.0, 0.97],
        matrix: [
          0.95, 0.06, -0.01,
          0.02, 0.97, 0.01,
          -0.01, 0.05, 0.96,
        ],
      };
    case 'Classic Neg.':
    case 'Nostalgic Neg.':
      return {
        monochrome: false,
        satScale: 0.9,
        contrastBoost: 0.18,
        lift: [0.012, 0.006, 0.002],
        gain: [1.04, 0.99, 0.94],
        matrix: [
          1.03, 0.02, -0.05,
          -0.01, 0.99, 0.02,
          -0.03, 0.05, 0.98,
        ],
      };
    case 'Vivid':
    case 'Velvia/Vivid':
      return {
        monochrome: false,
        satScale: 1.28,
        contrastBoost: 0.14,
        lift: [-0.006, -0.006, -0.004],
        gain: [1.02, 1.01, 1.02],
        matrix: [
          1.07, -0.04, -0.03,
          -0.03, 1.06, -0.03,
          -0.02, -0.04, 1.06,
        ],
      };
    case 'Bleach Bypass':
    case 'ETERNA Bleach Bypass':
      return {
        monochrome: false,
        satScale: 0.42,
        contrastBoost: 0.34,
        lift: [-0.012, -0.01, -0.006],
        gain: [1.03, 1.03, 1.05],
        matrix: IDENTITY_MATRIX,
      };
    case 'Cinema (Yellow)':
      return {
        monochrome: false,
        satScale: 0.9,
        contrastBoost: 0.1,
        lift: [0.01, 0.012, 0.004],
        gain: [1.05, 1.02, 0.9],
        matrix: [
          1.02, 0.02, -0.04,
          0.01, 1.0, -0.01,
          -0.02, 0.04, 0.98,
        ],
      };
    case 'Cinema (Green)':
      return {
        monochrome: false,
        satScale: 0.88,
        contrastBoost: 0.1,
        lift: [0.002, 0.014, 0.012],
        gain: [0.96, 1.04, 0.98],
        matrix: [
          0.96, 0.05, -0.01,
          -0.01, 1.02, -0.01,
          -0.01, 0.04, 0.97,
        ],
      };
    case 'Retro':
      return {
        monochrome: false,
        satScale: 0.78,
        contrastBoost: -0.04,
        lift: [0.02, 0.014, 0.004],
        gain: [1.03, 1.0, 0.92],
        matrix: IDENTITY_MATRIX,
      };
    case 'Cross Processing':
      return {
        monochrome: false,
        satScale: 1.08,
        contrastBoost: 0.16,
        lift: [0.002, 0.018, 0.022],
        gain: [1.06, 1.02, 0.9],
        matrix: IDENTITY_MATRIX,
      };
    case 'ETERNA/Cinema':
    case 'ASTIA/Soft':
    case 'PRO Neg. Std':
    case 'REALA ACE':
      return {
        monochrome: false,
        satScale: 0.88,
        contrastBoost: -0.08,
        lift: [0.01, 0.01, 0.012],
        gain: [0.99, 1.0, 1.0],
        matrix: IDENTITY_MATRIX,
      };
    case 'Monotone':
    case 'Soft Monotone':
    case 'Hard Monotone':
    case 'Hi-Contrast B&W':
    case 'ACROS':
    case 'Monochrome':
    case 'Sepia': {
      const contrastBoost =
        effect === 'Hi-Contrast B&W' ? 0.55 :
        effect === 'Hard Monotone' ? 0.28 :
        effect === 'Soft Monotone' ? -0.14 :
        effect === 'ACROS' ? 0.2 : 0.08;
      return {
        monochrome: true,
        satScale: 0,
        contrastBoost,
        lift: [0, 0, 0],
        gain: [1, 1, 1],
        matrix: IDENTITY_MATRIX,
      };
    }
    default:
      return {
        monochrome: false,
        satScale: 1,
        contrastBoost: 0,
        lift: [0, 0, 0],
        gain: [1, 1, 1],
        matrix: IDENTITY_MATRIX,
      };
  }
}

function wbMultipliers(recipe: RecipeV1): RgbTriplet {
  let rGain = 1;
  let gGain = 1;
  let bGain = 1;

  switch (recipe.wb.mode) {
    case 'Daylight':
      rGain *= 1.01;
      bGain *= 0.99;
      break;
    case 'Shade':
      rGain *= 1.07;
      bGain *= 0.92;
      break;
    case 'Cloudy':
      rGain *= 1.04;
      bGain *= 0.95;
      break;
    case 'Tungsten':
    case 'Incandescent':
      rGain *= 0.86;
      bGain *= 1.15;
      break;
    case 'Fluorescent D':
    case 'Fluorescent 1':
      gGain *= 0.97;
      bGain *= 1.03;
      break;
    case 'Fluorescent N':
    case 'Fluorescent 2':
      rGain *= 1.02;
      gGain *= 0.96;
      break;
    case 'Fluorescent W':
    case 'Fluorescent 3':
      rGain *= 1.04;
      gGain *= 0.97;
      bGain *= 0.97;
      break;
    case 'CTE':
      rGain *= 1.05;
      bGain *= 0.96;
      break;
    case 'Color Temp':
    case 'Kelvin': {
      const kelvin = recipe.wb.kelvin ?? 5600;
      const delta = (kelvin - 5600) / 3600;
      rGain *= 1 + delta * 0.18;
      bGain *= 1 - delta * 0.18;
      break;
    }
    default:
      break;
  }

  const aShift = recipe.wb.shift.a * 0.018;
  const gShift = recipe.wb.shift.g * 0.016;
  rGain *= 1 + aShift;
  bGain *= 1 - aShift;
  gGain *= 1 + gShift;
  rGain *= 1 - gShift * 0.35;
  bGain *= 1 - gShift * 0.35;

  const avg = (rGain + gGain + bGain) / 3;
  return [rGain / avg, gGain / avg, bGain / avg];
}

function applyToneCurve(x: number, contrast: number, highlights: number, shadows: number, keyShift: number): number {
  let y = clamp01(x);
  // Subtle key lift/shift
  y = clamp01(y + keyShift * 0.035 * (1 - Math.abs(2 * y - 1)));

  // Shadow & highlight smooth weights
  const shadowWeight = Math.pow(1 - y, 2) * y * 4;
  const highlightWeight = Math.pow(y, 2) * (1 - y) * 4;
  y = clamp01(y - shadows * 0.045 * shadowWeight + highlights * 0.045 * highlightWeight);

  // S-curve contrast around perceptual midpoint
  const k = Math.max(-0.7, Math.min(1.2, contrast));
  if (Math.abs(k) > 0.0001) {
    const centered = y - 0.5;
    const s = centered + k * centered * (0.25 - centered * centered) * 2.4;
    y = clamp01(0.5 + s);
  }
  return y;
}

function rotateHue(r: number, g: number, b: number, radians: number): RgbTriplet {
  const cosA = Math.cos(radians);
  const sinA = Math.sin(radians);
  const third = 1 / 3;
  const sqrtThird = Math.sqrt(third);

  const m00 = cosA + (1 - cosA) * third;
  const m01 = third * (1 - cosA) - sqrtThird * sinA;
  const m02 = third * (1 - cosA) + sqrtThird * sinA;
  const m10 = third * (1 - cosA) + sqrtThird * sinA;
  const m11 = cosA + third * (1 - cosA);
  const m12 = third * (1 - cosA) - sqrtThird * sinA;
  const m20 = third * (1 - cosA) - sqrtThird * sinA;
  const m21 = third * (1 - cosA) + sqrtThird * sinA;
  const m22 = cosA + third * (1 - cosA);

  return [
    r * m00 + g * m01 + b * m02,
    r * m10 + g * m11 + b * m12,
    r * m20 + g * m21 + b * m22,
  ];
}

export function evaluateRecipeColor(rIn: number, gIn: number, bIn: number, recipe: RecipeV1): RgbTriplet {
  const profile = getEffectProfile(recipe.look.effect);
  const [wbR, wbG, wbB] = wbMultipliers(recipe);
  const expGain = Math.pow(2, recipe.look.exposureBias * 0.65);

  let r = srgbToLinear(clamp01(rIn)) * wbR * expGain;
  let g = srgbToLinear(clamp01(gIn)) * wbG * expGain;
  let b = srgbToLinear(clamp01(bIn)) * wbB * expGain;

  // Base profile matrix + lift/gain
  const m = profile.matrix;
  const mr = r * m[0] + g * m[1] + b * m[2];
  const mg = r * m[3] + g * m[4] + b * m[5];
  const mb = r * m[6] + g * m[7] + b * m[8];

  r = clamp01(mr * profile.gain[0] + profile.lift[0]);
  g = clamp01(mg * profile.gain[1] + profile.lift[1]);
  b = clamp01(mb * profile.gain[2] + profile.lift[2]);

  // Hue shift (Ricoh)
  if (!profile.monochrome && recipe.look.hue !== 0) {
    const [hr, hg, hb] = rotateHue(r, g, b, recipe.look.hue * 0.085);
    r = clamp01(hr);
    g = clamp01(hg);
    b = clamp01(hb);
  }

  // Convert to perceptual space for tone & saturation shaping
  let sr = linearToSrgb(r);
  let sg = linearToSrgb(g);
  let sb = linearToSrgb(b);

  const totalContrast = profile.contrastBoost + recipe.look.contrast * 0.12 + recipe.look.clarity * 0.03;
  sr = applyToneCurve(sr, totalContrast, recipe.look.contrastHighlight, recipe.look.contrastShadow, recipe.look.highLowKey);
  sg = applyToneCurve(sg, totalContrast, recipe.look.contrastHighlight, recipe.look.contrastShadow, recipe.look.highLowKey);
  sb = applyToneCurve(sb, totalContrast, recipe.look.contrastHighlight, recipe.look.contrastShadow, recipe.look.highLowKey);

  if (profile.monochrome) {
    let wr = 0.299;
    let wg = 0.587;
    let wb = 0.114;
    switch (recipe.look.filterEffect) {
      case 'Yellow':
        wr = 0.42; wg = 0.52; wb = 0.06;
        break;
      case 'Orange':
        wr = 0.54; wg = 0.42; wb = 0.04;
        break;
      case 'Red':
        wr = 0.68; wg = 0.28; wb = 0.04;
        break;
      case 'Green':
        wr = 0.18; wg = 0.72; wb = 0.10;
        break;
      default:
        break;
    }
    const luma = clamp01(sr * wr + sg * wg + sb * wb);
    const effectiveToning = recipe.look.effect === 'Sepia' && recipe.look.toning === 'Off' ? 'Sepia' : recipe.look.toning;
    switch (effectiveToning) {
      case 'Sepia':
        sr = clamp01(luma * 1.07 + 0.03);
        sg = clamp01(luma * 0.99 + 0.01);
        sb = clamp01(luma * 0.85);
        break;
      case 'Warm':
        sr = clamp01(luma * 1.04 + 0.015);
        sg = clamp01(luma * 1.0);
        sb = clamp01(luma * 0.92);
        break;
      case 'Cool':
        sr = clamp01(luma * 0.94);
        sg = clamp01(luma * 0.99);
        sb = clamp01(luma * 1.06 + 0.015);
        break;
      case 'Green':
        sr = clamp01(luma * 0.95);
        sg = clamp01(luma * 1.04 + 0.01);
        sb = clamp01(luma * 0.96);
        break;
      case 'Magenta':
        sr = clamp01(luma * 1.04 + 0.01);
        sg = clamp01(luma * 0.95);
        sb = clamp01(luma * 1.03 + 0.01);
        break;
      default:
        sr = luma;
        sg = luma;
        sb = luma;
        break;
    }
  } else {
    const luma = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
    const satMultiplier = Math.max(0, profile.satScale * (1 + recipe.look.saturation * 0.14));
    sr = clamp01(luma + (sr - luma) * satMultiplier);
    sg = clamp01(luma + (sg - luma) * satMultiplier);
    sb = clamp01(luma + (sb - luma) * satMultiplier);

    // Fujifilm Color Chrome Effect: deepens highly saturated midtones
    if (recipe.look.chromeEffect !== 'Off') {
      const strength = recipe.look.chromeEffect === 'Strong' ? 0.22 : 0.11;
      const maxC = Math.max(sr, sg, sb);
      const minC = Math.min(sr, sg, sb);
      const chroma = maxC - minC;
      const darken = 1 - chroma * strength * (1 - Math.abs(luma - 0.5));
      sr = clamp01(sr * darken);
      sg = clamp01(sg * darken);
      sb = clamp01(sb * darken);
    }

    // Fujifilm Color Chrome FX Blue: deepens saturated blues
    if (recipe.look.chromeBlue !== 'Off') {
      const strength = recipe.look.chromeBlue === 'Strong' ? 0.26 : 0.13;
      const blueDominance = Math.max(0, sb - Math.max(sr, sg));
      const blueScale = 1 - blueDominance * strength;
      sr = clamp01(sr * blueScale);
      sg = clamp01(sg * blueScale);
      sb = clamp01(sb * (1 - blueDominance * strength * 0.45));
    }
  }

  return [clamp01(sr), clamp01(sg), clamp01(sb)];
}

export function applyRecipeToImageBuffer(source: SyntheticImageBuffer, recipe: RecipeV1): SyntheticImageBuffer {
  const out = new Uint8ClampedArray(source.data.length);
  const { width, height, data } = source;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const maxR2 = cx * cx + cy * cy || 1;
  const shading = recipe.look.shading;
  const grainStrength =
    recipe.look.grain === 'Off' ? 0 :
    recipe.look.grain.startsWith('Strong') ? 0.045 :
    recipe.look.grain === 'Medium' ? 0.03 : 0.018;

  for (let y = 0; y < height; y += 1) {
    const dy = y - cy;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const [rOut, gOut, bOut] = evaluateRecipeColor(
        data[idx] / 255,
        data[idx + 1] / 255,
        data[idx + 2] / 255,
        recipe,
      );

      let r = rOut;
      let g = gOut;
      let b = bOut;

      if (shading !== 0) {
        const dx = x - cx;
        const radial = (dx * dx + dy * dy) / maxR2;
        const vignette = 1 + shading * 0.09 * radial;
        r = clamp01(r * vignette);
        g = clamp01(g * vignette);
        b = clamp01(b * vignette);
      }

      if (grainStrength > 0) {
        const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
        const noise = ((hash - Math.floor(hash)) - 0.5) * 2 * grainStrength;
        r = clamp01(r + noise);
        g = clamp01(g + noise);
        b = clamp01(b + noise);
      }

      out[idx] = Math.round(r * 255);
      out[idx + 1] = Math.round(g * 255);
      out[idx + 2] = Math.round(b * 255);
      out[idx + 3] = data[idx + 3];
    }
  }

  return { width, height, data: out };
}

// Standard 24-patch synthetic Macbeth-style reference sRGB values
export const COLORCHECKER_PATCHES: readonly (readonly [string, number, number, number])[] = [
  ['Dark Skin', 115, 82, 68],
  ['Light Skin', 194, 150, 130],
  ['Blue Sky', 98, 122, 157],
  ['Foliage', 87, 108, 67],
  ['Blue Flower', 133, 128, 177],
  ['Bluish Green', 103, 189, 170],
  ['Orange', 214, 126, 44],
  ['Purplish Blue', 80, 91, 166],
  ['Moderate Red', 193, 90, 99],
  ['Purple', 94, 60, 108],
  ['Yellow Green', 157, 188, 64],
  ['Orange Yellow', 224, 163, 46],
  ['Blue', 56, 61, 150],
  ['Green', 70, 148, 73],
  ['Red', 175, 54, 60],
  ['Yellow', 231, 199, 31],
  ['Magenta', 187, 86, 149],
  ['Cyan', 8, 133, 161],
  ['White 9.5', 243, 243, 242],
  ['Neutral 8', 200, 200, 200],
  ['Neutral 6.5', 160, 160, 160],
  ['Neutral 5', 122, 122, 121],
  ['Neutral 3.5', 85, 85, 85],
  ['Black 2', 52, 52, 52],
];

const SKIN_TONE_SWATCHES: readonly (readonly [number, number, number])[] = [
  [244, 214, 196],
  [226, 184, 156],
  [198, 148, 118],
  [165, 114, 84],
  [124, 82, 60],
  [84, 54, 40],
];

export function generateSyntheticReferenceChart(width = 720, height = 480): SyntheticImageBuffer {
  const data = new Uint8ClampedArray(width * height * 4);

  const setPixel = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = (y * width + x) * 4;
    data[idx] = Math.round(Math.max(0, Math.min(255, r)));
    data[idx + 1] = Math.round(Math.max(0, Math.min(255, g)));
    data[idx + 2] = Math.round(Math.max(0, Math.min(255, b)));
    data[idx + 3] = 255;
  };

  // Matte neutral charcoal backdrop (#1c1d21)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      setPixel(x, y, 28, 29, 33);
    }
  }

  const pad = Math.round(width * 0.03);
  const innerW = width - pad * 2;

  // Band 1: Daylight sky + warm horizon gradient (top 22%)
  const skyY = pad;
  const skyH = Math.round(height * 0.2);
  for (let y = skyY; y < skyY + skyH; y += 1) {
    const ty = (y - skyY) / Math.max(1, skyH - 1);
    for (let x = pad; x < pad + innerW; x += 1) {
      const tx = (x - pad) / Math.max(1, innerW - 1);
      // Left-to-right daylight blue sky to golden horizon, top-to-bottom zenith to haze
      const zenithR = 44 + tx * 116;
      const zenithG = 104 + tx * 42;
      const zenithB = 188 - tx * 58;
      const horizR = 176 + tx * 70;
      const horizG = 202 - tx * 12;
      const horizB = 228 - tx * 88;
      const r = zenithR * (1 - ty) + horizR * ty;
      const g = zenithG * (1 - ty) + horizG * ty;
      const b = zenithB * (1 - ty) + horizB * ty;
      setPixel(x, y, r, g, b);
    }
  }

  // Band 2: Skin tone ramp (left 50%) + continuous gray step wedge (right 50%)
  const stripY = skyY + skyH + Math.round(pad * 0.65);
  const stripH = Math.round(height * 0.11);
  const halfW = Math.floor((innerW - Math.round(pad * 0.6)) / 2);

  for (let i = 0; i < SKIN_TONE_SWATCHES.length; i += 1) {
    const [sr, sg, sb] = SKIN_TONE_SWATCHES[i];
    const x0 = pad + Math.floor((i * halfW) / SKIN_TONE_SWATCHES.length);
    const x1 = pad + Math.floor(((i + 1) * halfW) / SKIN_TONE_SWATCHES.length);
    for (let y = stripY; y < stripY + stripH; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        setPixel(x, y, sr, sg, sb);
      }
    }
  }

  const rampX = pad + halfW + Math.round(pad * 0.6);
  const rampW = pad + innerW - rampX;
  for (let y = stripY; y < stripY + stripH; y += 1) {
    for (let x = rampX; x < rampX + rampW; x += 1) {
      const t = (x - rampX) / Math.max(1, rampW - 1);
      const v = 18 + t * 232;
      setPixel(x, y, v, v, v);
    }
  }

  // Band 3: 6x4 Macbeth-style 24-patch ColorChecker grid
  const gridY = stripY + stripH + Math.round(pad * 0.75);
  const gridH = height - gridY - pad;
  const cols = 6;
  const rows = 4;
  const gap = Math.max(4, Math.round(width * 0.011));
  const cellW = Math.floor((innerW - gap * (cols - 1)) / cols);
  const cellH = Math.floor((gridH - gap * (rows - 1)) / rows);

  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const patch = COLORCHECKER_PATCHES[row * cols + col];
      if (!patch) continue;
      const [, pr, pg, pb] = patch;
      const x0 = pad + col * (cellW + gap);
      const y0 = gridY + row * (cellH + gap);
      for (let y = y0; y < y0 + cellH; y += 1) {
        for (let x = x0; x < x0 + cellW; x += 1) {
          setPixel(x, y, pr, pg, pb);
        }
      }
    }
  }

  return { width, height, data };
}

export function generateCubeLut(recipe: RecipeV1, size = 33): string {
  if (!Number.isInteger(size) || size < 2 || size > 65) {
    throw new Error(`Invalid LUT size: ${size}. Expected integer in [2, 65].`);
  }
  const fp = fingerprintRecipe(recipe);
  const safeTitle = recipe.name.replace(/["\r\n]/g, '').trim() || 'Colorful Recipe';
  const lines: string[] = [
    '# Created by Colorful Studio (Cozy Commons)',
    `# Camera: ${recipe.camera}`,
    `# Fingerprint: ${fp}`,
    `TITLE "${safeTitle}"`,
    `LUT_3D_SIZE ${size}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];

  const denom = size - 1;
  // Standard Adobe/Resolve/GRKit 3D LUT order: Blue outer, Green middle, Red inner
  for (let bi = 0; bi < size; bi += 1) {
    const bIn = bi / denom;
    for (let gi = 0; gi < size; gi += 1) {
      const gIn = gi / denom;
      for (let ri = 0; ri < size; ri += 1) {
        const rIn = ri / denom;
        const [rOut, gOut, bOut] = evaluateRecipeColor(rIn, gIn, bIn, recipe);
        lines.push(`${rOut.toFixed(6)} ${gOut.toFixed(6)} ${bOut.toFixed(6)}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export function sampleRecipeSwatchStrip(recipe: RecipeV1): readonly string[] {
  const samplePatches = [
    COLORCHECKER_PATCHES[1],  // Light Skin
    COLORCHECKER_PATCHES[2],  // Blue Sky
    COLORCHECKER_PATCHES[3],  // Foliage
    COLORCHECKER_PATCHES[6],  // Orange
    COLORCHECKER_PATCHES[14], // Red
    COLORCHECKER_PATCHES[21], // Neutral 5
  ];
  return samplePatches.map(([, r, g, b]) => {
    const [ro, go, bo] = evaluateRecipeColor(r / 255, g / 255, b / 255, recipe);
    const toHex = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');
    return `#${toHex(ro)}${toHex(go)}${toHex(bo)}`;
  });
}
