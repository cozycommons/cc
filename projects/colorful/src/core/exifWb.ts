/**
 * ExifTool White Balance Sign & Scale Converter
 *
 * Documents two well-known MakerNote conventions in ExifTool:
 *
 * 1. Pentax / Ricoh (`Image::ExifTool::Pentax`, Pentax.pm:5263-5270):
 *    - `WBShiftAB` (int8s): positive is a shift toward **Blue** (`+B`), negative toward Amber (`-A`).
 *    - `WBShiftGM` (int8s): positive is a shift toward **Green** (`+G`), negative toward Magenta (`-M`).
 *    Colorful uses the Ricoh camera menu convention (`a_b`: `+A / -B`, `g_m`: `+M / -G`),
 *    so both axes negate cleanly between ExifTool and Colorful.
 *
 * 2. Fujifilm (`Image::ExifTool::FujiFilm`, tag 0x100a `WhiteBalanceFineTune`):
 *    - Printed as `"Red +40, Blue -60"` (or raw int32s pair `[40, -60]`).
 *    - Modern X-Trans cameras store values multiplied by 20 (`±180` -> `±9` menu steps).
 */

export interface ColorfulRicohWbShift {
  readonly a: number; // +Amber / -Blue (-14..+14)
  readonly g: number; // +Magenta / -Green (-14..+14)
}

export interface ExifPentaxWbShift {
  readonly wbShiftAb: number; // +Blue / -Amber (ExifTool Pentax.pm:5263)
  readonly wbShiftGm: number; // +Green / -Magenta (ExifTool Pentax.pm:5267)
}

export interface ParsedFujiExifWbFineTune {
  readonly r: number; // Fuji R menu step (-9..+9)
  readonly b: number; // Fuji B menu step (-9..+9)
  readonly rawR: number;
  readonly rawB: number;
  readonly divisor: 1 | 20;
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

function clampInt(n: number, min: number, max: number): number {
  return normalizeZero(Math.max(min, Math.min(max, Math.round(n))));
}

/**
 * Convert ExifTool Pentax/Ricoh MakerNote `WBShiftAB` (+B) and `WBShiftGM` (+G)
 * into Colorful's Ricoh shift convention (`a`: +A/-B, `g`: +M/-G).
 */
export function exifPentaxWbShiftToColorful(wbShiftAb: number, wbShiftGm: number): ColorfulRicohWbShift {
  return {
    a: clampInt(-wbShiftAb, -14, 14),
    g: clampInt(-wbShiftGm, -14, 14),
  };
}

/**
 * Convert Colorful's Ricoh shift (`a`: +A/-B, `g`: +M/-G) into ExifTool
 * Pentax/Ricoh MakerNote `WBShiftAB` (+B) and `WBShiftGM` (+G).
 */
export function colorfulWbShiftToExifPentax(a: number, g: number): ExifPentaxWbShift {
  return {
    wbShiftAb: clampInt(-a, -14, 14),
    wbShiftGm: clampInt(-g, -14, 14),
  };
}

export function parseExifPentaxWbShift(
  tags: Readonly<{ WBShiftAB?: number | string | null; WBShiftGM?: number | string | null }>,
): ColorfulRicohWbShift | null {
  const rawAb = typeof tags.WBShiftAB === 'number'
    ? tags.WBShiftAB
    : typeof tags.WBShiftAB === 'string' && /^[+-]?\d+$/.test(tags.WBShiftAB.trim())
      ? Number.parseInt(tags.WBShiftAB.trim(), 10)
      : null;
  const rawGm = typeof tags.WBShiftGM === 'number'
    ? tags.WBShiftGM
    : typeof tags.WBShiftGM === 'string' && /^[+-]?\d+$/.test(tags.WBShiftGM.trim())
      ? Number.parseInt(tags.WBShiftGM.trim(), 10)
      : null;

  if (rawAb === null && rawGm === null) {
    return null;
  }
  return exifPentaxWbShiftToColorful(rawAb ?? 0, rawGm ?? 0);
}

/**
 * Parse Fujifilm `WhiteBalanceFineTune` from ExifTool string (`"Red +40, Blue -60"`,
 * `"Red +2, Blue -3"`, `"40 -60"`) or numeric tuple `[rawR, rawB]`.
 */
export function parseExifFujiWbFineTune(
  input: string | readonly [number, number],
  scale: 'auto' | 'raw20' | 'steps' = 'auto',
): ParsedFujiExifWbFineTune | null {
  let rawR: number;
  let rawB: number;

  if (typeof input !== 'string') {
    if (input.length < 2 || !Number.isFinite(input[0]) || !Number.isFinite(input[1])) {
      return null;
    }
    rawR = Math.round(input[0]);
    rawB = Math.round(input[1]);
  } else {
    const text = input.trim();
    const labeled = /red\s*[:=]?\s*([+-]?\d+)\s*[,/& ]+\s*blue\s*[:=]?\s*([+-]?\d+)/i.exec(text);
    const shortLabeled = /\bR\s*[:=]?\s*([+-]?\d+)\s*[,/& ]+\s*B\s*[:=]?\s*([+-]?\d+)/i.exec(text);
    const pair = /^([+-]?\d+)\s+([+-]?\d+)$/.exec(text);
    const match = labeled ?? shortLabeled ?? pair;
    if (!match) return null;
    rawR = Number.parseInt(match[1], 10);
    rawB = Number.parseInt(match[2], 10);
  }

  let divisor: 1 | 20;
  if (scale === 'raw20') {
    divisor = 20;
  } else if (scale === 'steps') {
    divisor = 1;
  } else {
    const exceedsStepRange = Math.abs(rawR) > 9 || Math.abs(rawB) > 9;
    const exactMultiplesOf20 =
      (rawR !== 0 || rawB !== 0) && rawR % 20 === 0 && rawB % 20 === 0;
    divisor = exceedsStepRange || exactMultiplesOf20 ? 20 : 1;
  }

  return {
    r: clampInt(rawR / divisor, -9, 9),
    b: clampInt(rawB / divisor, -9, 9),
    rawR: normalizeZero(rawR),
    rawB: normalizeZero(rawB),
    divisor,
  };
}

export function formatExifFujiWbFineTune(r: number, b: number, divisor: 1 | 20 = 20): string {
  const scaledR = clampInt(r, -9, 9) * divisor;
  const scaledB = clampInt(b, -9, 9) * divisor;
  const fmt = (v: number) => (v >= 0 ? `+${v}` : `${v}`);
  return `Red ${fmt(scaledR)}, Blue ${fmt(scaledB)}`;
}
