import { GR4_BLE_LOOK_IDS } from './ble.ts';
import { exifPentaxWbShiftToColorful, parseExifFujiWbFineTune } from './exifWb.ts';
import {
  CAMERAS,
  validateRecipeV1,
  type CameraId,
  type NumericRange,
  type RecipeV1,
} from './recipeV1.ts';

export type ExifLightingRegime =
  | 'daylight_bright'
  | 'shade_overcast'
  | 'indoor_warm'
  | 'night'
  | 'unknown';

export interface ParsedJpegExif {
  readonly hasExif: boolean;
  readonly make: string | null;
  readonly model: string | null;
  readonly detectedCamera: CameraId | null;
  readonly dateTime: string | null;
  readonly exposureTime: number | null;
  readonly fNumber: number | null;
  readonly iso: number | null;
  readonly exposureBias: number | null;
  readonly flashFired: boolean | null;
  readonly ev100: number | null;
  readonly lightingRegime: ExifLightingRegime;
  readonly wbMode: string | null;
  readonly wbShift: { readonly a: number; readonly g: number } | null;
  readonly lookEffect: string | null;
  readonly saturation: number | null;
  readonly contrast: number | null;
  readonly sharpness: number | null;
  readonly hue: number | null;
  readonly highLowKey: number | null;
  readonly filterEffect: RecipeV1['look']['filterEffect'] | null;
  readonly makerNoteBrand: 'ricoh' | 'fujifilm' | null;
}

export interface ExifRecipePatchResult {
  readonly recipe: RecipeV1;
  readonly changed: boolean;
  readonly appliedFields: readonly string[];
  readonly summary: string;
}

const MAX_JPEG_SEGMENTS = 1024;
const MAX_IFD_ENTRIES = 256;
const MAX_IFD_DEPTH = 4;

const LOOK_NAME_BY_BLE_ID = new Map<number, string>(
  Object.entries(GR4_BLE_LOOK_IDS).map(([name, id]) => [id, name]),
);

const PENTAX_WB_CODES: Readonly<Record<number, string>> = {
  0: 'Auto',
  1: 'Daylight',
  2: 'Shade',
  3: 'Flash',
  4: 'Tungsten',
  5: 'Manual',
  6: 'Fluorescent D',
  7: 'Fluorescent N',
  8: 'Fluorescent W',
  9: 'Cloudy',
  10: 'Fluorescent L',
  11: 'Auto',
  14: 'CTE',
  15: 'Color Temp',
  17: 'Auto',
};

const PENTAX_IMAGE_TONES: Readonly<Record<number, string>> = {
  0: 'Standard',
  1: 'Vivid',
  2: 'Standard',
  3: 'Vivid',
  4: 'Vivid',
  5: 'Monotone',
  6: 'Positive Film',
  7: 'Positive Film',
  8: 'Bleach Bypass',
  10: 'Cross Processing',
  13: 'Negative Film',
};

// ExifTool Pentax.pm: 0x001f (Saturation), 0x0020 (Contrast), 0x0021 (Sharpness), 0x0067 (Hue)
const PENTAX_SLIDER_TABLE: Readonly<Record<number, number>> = {
  0: -2,
  1: 0,
  2: 2,
  3: -1,
  4: 1,
  5: -3,
  6: 3,
  7: -4,
  8: 4,
};

const FUJI_WB_CODES: Readonly<Record<number, string>> = {
  0x000: 'Auto',
  0x001: 'Auto White Priority',
  0x002: 'Auto Ambience Priority',
  0x100: 'Daylight',
  0x200: 'Shade',
  0x300: 'Fluorescent 1',
  0x301: 'Fluorescent 2',
  0x302: 'Fluorescent 3',
  0x303: 'Fluorescent 3',
  0x304: 'Fluorescent 3',
  0x400: 'Incandescent',
  0x600: 'Underwater',
  0xff0: 'Kelvin',
};

const FUJI_FILM_MODES: Readonly<Record<number, string>> = {
  0x000: 'PROVIA/Standard',
  0x120: 'ASTIA/Soft',
  0x200: 'Velvia/Vivid',
  0x400: 'Velvia/Vivid',
  0x500: 'PRO Neg. Std',
  0x501: 'PRO Neg. Hi',
  0x600: 'Classic Chrome',
  0x700: 'ETERNA/Cinema',
  0x800: 'Classic Neg.',
  0x900: 'ETERNA Bleach Bypass',
  0xa00: 'Nostalgic Neg.',
  0xb00: 'REALA ACE',
};

const FUJI_SATURATION_CODES: Readonly<Record<number, number>> = {
  0x000: 0,
  0x080: 1,
  0x100: 2,
  0x0c0: 3,
  0x0e0: 4,
  0x180: -1,
  0x200: -2,
  0x400: -2,
  0x4c0: -3,
  0x4e0: -4,
};

const WB_ALIASES: Readonly<Record<string, string>> = {
  auto: 'Auto',
  'multi auto': 'Multi Auto',
  'multi-p auto': 'Auto',
  'auto white priority': 'Auto White Priority',
  'auto (white priority)': 'Auto White Priority',
  'auto warmth priority': 'Auto Warmth Priority',
  'auto ambience priority': 'Auto Ambience Priority',
  'auto (ambiance priority)': 'Auto Ambience Priority',
  daylight: 'Daylight',
  shade: 'Shade',
  cloudy: 'Cloudy',
  tungsten: 'Tungsten',
  incandescent: 'Incandescent',
  manual: 'Manual',
  'daylight fluorescent': 'Fluorescent D',
  'day white fluorescent': 'Fluorescent N',
  'white fluorescent': 'Fluorescent W',
  'cool white fluorescent': 'Fluorescent W',
  'warm white fluorescent': 'Fluorescent L',
  'fluorescent d': 'Fluorescent D',
  'fluorescent n': 'Fluorescent N',
  'fluorescent w': 'Fluorescent W',
  'fluorescent l': 'Fluorescent L',
  'fluorescent 1': 'Fluorescent 1',
  'fluorescent 2': 'Fluorescent 2',
  'fluorescent 3': 'Fluorescent 3',
  cte: 'CTE',
  'color temperature enhancement': 'CTE',
  'color temperature': 'Color Temp',
  'color temp': 'Color Temp',
  kelvin: 'Kelvin',
  underwater: 'Underwater',
};

export function normalizeWbMode(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return WB_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function estimateEv100(
  fNumber: number | null | undefined,
  exposureTime: number | null | undefined,
  iso: number | null | undefined,
): number | null {
  if (
    typeof fNumber !== 'number' ||
    typeof exposureTime !== 'number' ||
    typeof iso !== 'number' ||
    !Number.isFinite(fNumber) ||
    !Number.isFinite(exposureTime) ||
    !Number.isFinite(iso) ||
    fNumber <= 0 ||
    exposureTime <= 0 ||
    iso <= 0
  ) {
    return null;
  }
  const ev = Math.log2((fNumber * fNumber) / exposureTime) - Math.log2(iso / 100);
  return Number.isFinite(ev) ? Math.round(ev * 10) / 10 : null;
}

export function classifyLightingRegime(
  ev100: number | null | undefined,
  options?: { readonly flashFired?: boolean | null; readonly wbMode?: string | null },
): ExifLightingRegime {
  if (options?.flashFired === true) return 'night';
  if (typeof ev100 === 'number' && Number.isFinite(ev100)) {
    if (ev100 >= 11) return 'daylight_bright';
    if (ev100 >= 8) return 'shade_overcast';
    if (ev100 >= 4) return 'indoor_warm';
    return 'night';
  }
  const wb = options?.wbMode?.toLowerCase() ?? '';
  if (wb.includes('tungsten') || wb.includes('incandescent')) return 'indoor_warm';
  if (wb.includes('shade') || wb.includes('cloudy')) return 'shade_overcast';
  if (wb.includes('daylight')) return 'daylight_bright';
  return 'unknown';
}

function detectCameraId(make: string | null, model: string | null): CameraId | null {
  const combined = `${make ?? ''} ${model ?? ''}`.toUpperCase();
  if (combined.includes('GR IV') || combined.includes('GR4')) return 'ricoh-gr4';
  if (combined.includes('GR III') || combined.includes('GR3')) return 'ricoh-gr3';
  if (/\bX100VI\b/.test(combined)) return 'fuji-x';
  if (/\bX100V\b/.test(combined)) return 'fuji-x100v';
  if (combined.includes('FUJIFILM') || /\bX-(?:T|E|PRO|H|S|M|A)\d/i.test(combined) || combined.includes('X100')) {
    return 'fuji-x';
  }
  if (combined.includes('RICOH')) return 'ricoh-gr4';
  return null;
}

interface IfdEntry {
  readonly tag: number;
  readonly type: number;
  readonly count: number;
  readonly valueOffset: number;
  readonly raw4Offset: number;
}

function emptyExif(): ParsedJpegExif {
  return {
    hasExif: false,
    make: null,
    model: null,
    detectedCamera: null,
    dateTime: null,
    exposureTime: null,
    fNumber: null,
    iso: null,
    exposureBias: null,
    flashFired: null,
    ev100: null,
    lightingRegime: 'unknown',
    wbMode: null,
    wbShift: null,
    lookEffect: null,
    saturation: null,
    contrast: null,
    sharpness: null,
    hue: null,
    highLowKey: null,
    filterEffect: null,
    makerNoteBrand: null,
  };
}

function matchesAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function readAscii(bytes: Uint8Array, offset: number, maxLen: number): string {
  if (offset < 0 || maxLen <= 0 || offset >= bytes.length) return '';
  const end = Math.min(bytes.length, offset + maxLen);
  let out = '';
  for (let i = offset; i < end; i += 1) {
    const code = bytes[i];
    if (code === 0) break;
    if (code >= 0x20 && code <= 0x7e) {
      out += String.fromCharCode(code);
    }
  }
  return out.trim();
}

function readIfd(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  littleEndian: boolean,
  visited: Set<number>,
  depth: number,
): Map<number, IfdEntry> {
  const entries = new Map<number, IfdEntry>();
  if (depth > MAX_IFD_DEPTH) return entries;
  if (!Number.isInteger(offset) || offset < 0 || offset + 2 > bytes.length) return entries;
  if (visited.has(offset)) return entries;
  visited.add(offset);

  const rawCount = view.getUint16(offset, littleEndian);
  const count = Math.min(rawCount, MAX_IFD_ENTRIES);
  let pos = offset + 2;

  for (let i = 0; i < count; i += 1) {
    if (pos + 12 > bytes.length) break;
    const tag = view.getUint16(pos, littleEndian);
    const type = view.getUint16(pos + 2, littleEndian);
    const cnt = view.getUint32(pos + 4, littleEndian);
    const valueOffset = view.getUint32(pos + 8, littleEndian);
    entries.set(tag, {
      tag,
      type,
      count: cnt,
      valueOffset,
      raw4Offset: pos + 8,
    });
    pos += 12;
  }
  return entries;
}

function typeByteSize(type: number): number {
  switch (type) {
    case 1: // BYTE
    case 2: // ASCII
    case 6: // SBYTE
    case 7: // UNDEFINED
      return 1;
    case 3: // SHORT
    case 8: // SSHORT
      return 2;
    case 4: // LONG
    case 9: // SLONG
      return 4;
    case 5: // RATIONAL
    case 10: // SRATIONAL
      return 8;
    default:
      return 0;
  }
}

function resolveEntrySlice(
  bytes: Uint8Array,
  entry: IfdEntry,
  baseOffset: number,
): { readonly start: number; readonly byteLen: number } | null {
  const elemSize = typeByteSize(entry.type);
  if (elemSize === 0 || entry.count === 0) return null;
  // Cap absurd counts to prevent allocation / scan abuse
  const cappedCount = Math.min(entry.count, 4096);
  const byteLen = cappedCount * elemSize;
  const start = byteLen <= 4 ? entry.raw4Offset : baseOffset + entry.valueOffset;
  if (start < 0 || start + byteLen > bytes.length) return null;
  return { start, byteLen };
}

function readAsciiTag(bytes: Uint8Array, entry: IfdEntry | undefined, baseOffset: number): string | null {
  if (!entry || entry.type !== 2 || entry.count === 0) return null;
  const slice = resolveEntrySlice(bytes, entry, baseOffset);
  if (!slice) return null;
  const text = readAscii(bytes, slice.start, slice.byteLen);
  return text || null;
}

function readNumberArray(
  view: DataView,
  bytes: Uint8Array,
  entry: IfdEntry | undefined,
  littleEndian: boolean,
  baseOffset: number,
): number[] | null {
  if (!entry || entry.count === 0) return null;
  const slice = resolveEntrySlice(bytes, entry, baseOffset);
  if (!slice) return null;
  const elemSize = typeByteSize(entry.type);
  const count = Math.floor(slice.byteLen / elemSize);
  const out: number[] = [];

  for (let i = 0; i < count; i += 1) {
    const pos = slice.start + i * elemSize;
    switch (entry.type) {
      case 1:
        out.push(view.getUint8(pos));
        break;
      case 3:
        out.push(view.getUint16(pos, littleEndian));
        break;
      case 4:
        out.push(view.getUint32(pos, littleEndian));
        break;
      case 5: {
        const num = view.getUint32(pos, littleEndian);
        const den = view.getUint32(pos + 4, littleEndian);
        if (den === 0) return null;
        out.push(num / den);
        break;
      }
      case 6:
        out.push(view.getInt8(pos));
        break;
      case 8:
        out.push(view.getInt16(pos, littleEndian));
        break;
      case 9:
        out.push(view.getInt32(pos, littleEndian));
        break;
      case 10: {
        const num = view.getInt32(pos, littleEndian);
        const den = view.getInt32(pos + 4, littleEndian);
        if (den === 0) return null;
        out.push(num / den);
        break;
      }
      default:
        return null;
    }
  }
  return out;
}

function readSingleNumber(
  view: DataView,
  bytes: Uint8Array,
  entry: IfdEntry | undefined,
  littleEndian: boolean,
  baseOffset: number,
): number | null {
  const nums = readNumberArray(view, bytes, entry, littleEndian, baseOffset);
  if (!nums || nums.length === 0 || !Number.isFinite(nums[0])) return null;
  return nums[0];
}

function decodePentaxSlider(
  view: DataView,
  bytes: Uint8Array,
  entry: IfdEntry | undefined,
  littleEndian: boolean,
  baseOffset: number,
  isHue = false,
): number | null {
  if (!entry) return null;
  const val = readSingleNumber(view, bytes, entry, littleEndian, baseOffset);
  if (val === null) return null;
  if (entry.type === 8 || entry.type === 6 || entry.type === 9) {
    return Math.max(-4, Math.min(4, Math.round(val)));
  }
  if (isHue && val === 65535) return null;
  if (val in PENTAX_SLIDER_TABLE) {
    return PENTAX_SLIDER_TABLE[val];
  }
  // Signed 16-bit encoded in unsigned SHORT
  if (val >= 0xfffc && val <= 0xffff) {
    return val - 0x10000;
  }
  return null;
}

function extractExifApp1(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let pos = 2;
  let segments = 0;

  while (pos + 2 <= bytes.length && segments < MAX_JPEG_SEGMENTS) {
    segments += 1;
    // Skip any fill 0xFF padding bytes safely
    if (bytes[pos] !== 0xff) break;
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= bytes.length) break;

    const marker = bytes[pos];
    pos += 1;

    // SOS or EOI terminates header metadata scan
    if (marker === 0xda || marker === 0xd9) break;
    // Standalone markers without a length payload
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (pos + 2 > bytes.length) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    // Guard against zero-length / malformed length < 2 (prevents infinite loops!)
    if (segLen < 2) break;
    const segDataStart = pos + 2;
    const segEnd = pos + segLen;
    if (segEnd > bytes.length) break;

    if (marker === 0xe1 && segDataStart + 6 <= segEnd && matchesAscii(bytes, segDataStart, 'Exif\0\0')) {
      return bytes.subarray(segDataStart + 6, segEnd);
    }

    pos = segEnd;
  }

  return null;
}

function formatExifDateTime(raw: string | null): string | null {
  if (!raw) return null;
  if (raw.length >= 10 && raw[4] === ':' && raw[7] === ':') {
    return `${raw.slice(0, 4)}-${raw.slice(5, 7)}-${raw.slice(8).replace(' ', 'T')}`;
  }
  return raw;
}

/**
 * Pure TypeScript client-side JPEG EXIF + Ricoh/Pentax & Fujifilm MakerNote reader.
 * Immune to truncated, malformed, or crafted JPEG buffers — never throws.
 */
export function parseJpegExif(bytes: Uint8Array): ParsedJpegExif {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length < 4) {
      return emptyExif();
    }
    const app1 = extractExifApp1(bytes);
    if (!app1 || app1.length < 8) {
      return emptyExif();
    }

    const view = new DataView(app1.buffer, app1.byteOffset, app1.byteLength);
    let littleEndian: boolean;
    if (app1[0] === 0x49 && app1[1] === 0x49) {
      littleEndian = true;
    } else if (app1[0] === 0x4d && app1[1] === 0x4d) {
      littleEndian = false;
    } else {
      return emptyExif();
    }

    const tiffMagic = view.getUint16(2, littleEndian);
    if (tiffMagic !== 42) {
      return emptyExif();
    }

    const ifd0Offset = view.getUint32(4, littleEndian);
    const visited = new Set<number>();
    const ifd0 = readIfd(view, app1, ifd0Offset, littleEndian, visited, 0);
    if (ifd0.size === 0) {
      return emptyExif();
    }

    const make = readAsciiTag(app1, ifd0.get(0x010f), 0);
    const model = readAsciiTag(app1, ifd0.get(0x0110), 0);
    let dateTime = readAsciiTag(app1, ifd0.get(0x0132), 0);

    let exposureTime: number | null = null;
    let fNumber: number | null = null;
    let iso: number | null = null;
    let exposureBias: number | null = null;
    let flashFired: boolean | null = null;
    let wbMode: string | null = null;
    let wbShift: { readonly a: number; readonly g: number } | null = null;
    let lookEffect: string | null = null;
    let saturation: number | null = null;
    let contrast: number | null = null;
    let sharpness: number | null = null;
    let hue: number | null = null;
    let highLowKey: number | null = null;
    let filterEffect: RecipeV1['look']['filterEffect'] | null = null;
    let makerNoteBrand: 'ricoh' | 'fujifilm' | null = null;

    const exifPtr = readSingleNumber(view, app1, ifd0.get(0x8769), littleEndian, 0);
    if (exifPtr !== null) {
      const exifIfd = readIfd(view, app1, exifPtr, littleEndian, visited, 1);

      const dtOrig = readAsciiTag(app1, exifIfd.get(0x9003), 0);
      if (dtOrig) dateTime = dtOrig;

      const rawExp = readSingleNumber(view, app1, exifIfd.get(0x829a), littleEndian, 0);
      if (rawExp !== null && rawExp > 0) exposureTime = rawExp;

      const rawFNum = readSingleNumber(view, app1, exifIfd.get(0x829d), littleEndian, 0);
      if (rawFNum !== null && rawFNum > 0) fNumber = Math.round(rawFNum * 100) / 100;

      const rawIso = readSingleNumber(view, app1, exifIfd.get(0x8827), littleEndian, 0);
      if (rawIso !== null && rawIso > 0) iso = Math.round(rawIso);

      const rawBias = readSingleNumber(view, app1, exifIfd.get(0x9204), littleEndian, 0);
      if (rawBias !== null) exposureBias = Math.round(rawBias * 100) / 100;

      const rawFlash = readSingleNumber(view, app1, exifIfd.get(0x9209), littleEndian, 0);
      if (rawFlash !== null) flashFired = Boolean(Math.round(rawFlash) & 0x1);

      const rawWb = readSingleNumber(view, app1, exifIfd.get(0xa403), littleEndian, 0);
      if (rawWb === 0) wbMode = 'Auto';
      else if (rawWb === 1) wbMode = 'Manual';

      // MakerNote (0x927C)
      const mnEntry = exifIfd.get(0x927c);
      if (mnEntry && mnEntry.count >= 8) {
        const mnOff = mnEntry.valueOffset;
        if (mnOff >= 0 && mnOff + 10 <= app1.length) {
          // 1. Ricoh / Pentax MakerNote: "RICOH\0II"/"RICOH\0MM" or "AOC\0II"/"AOC\0MM"
          const isRicoh =
            matchesAscii(app1, mnOff, 'RICOH\0') &&
            (matchesAscii(app1, mnOff + 6, 'II') || matchesAscii(app1, mnOff + 6, 'MM'));
          const isAoc =
            matchesAscii(app1, mnOff, 'AOC\0') &&
            (matchesAscii(app1, mnOff + 4, 'II') || matchesAscii(app1, mnOff + 4, 'MM'));

          if (isRicoh || isAoc) {
            makerNoteBrand = 'ricoh';
            const mnLittleEndian = isRicoh
              ? app1[mnOff + 6] === 0x49
              : app1[mnOff + 4] === 0x49;
            const mnIfdOffset = isRicoh ? mnOff + 8 : mnOff + 6;
            const mnIfd = readIfd(view, app1, mnIfdOffset, mnLittleEndian, visited, 2);

            const wbCode = readSingleNumber(view, app1, mnIfd.get(0x0019), mnLittleEndian, 0);
            if (wbCode !== null && wbCode in PENTAX_WB_CODES) {
              wbMode = PENTAX_WB_CODES[wbCode];
            }

            const toneCode = readSingleNumber(view, app1, mnIfd.get(0x004f), mnLittleEndian, 0);
            if (toneCode !== null) {
              const codeInt = Math.round(toneCode);
              if (codeInt >= 256 && LOOK_NAME_BY_BLE_ID.has(codeInt - 256)) {
                lookEffect = LOOK_NAME_BY_BLE_ID.get(codeInt - 256) ?? null;
              } else if (codeInt in PENTAX_IMAGE_TONES) {
                lookEffect = PENTAX_IMAGE_TONES[codeInt];
              }
            }

            saturation = decodePentaxSlider(view, app1, mnIfd.get(0x001f), mnLittleEndian, 0);
            contrast = decodePentaxSlider(view, app1, mnIfd.get(0x0020), mnLittleEndian, 0);
            sharpness = decodePentaxSlider(view, app1, mnIfd.get(0x0021), mnLittleEndian, 0);
            hue = decodePentaxSlider(view, app1, mnIfd.get(0x0067), mnLittleEndian, 0, true);

            const rawKey = readSingleNumber(view, app1, mnIfd.get(0x006c), mnLittleEndian, 0);
            if (rawKey !== null) {
              highLowKey = Math.max(-4, Math.min(4, Math.round(rawKey)));
            }

            // ColorInfo (0x0222): byte 16 = WBShiftAB (+B, int8s), byte 17 = WBShiftGM (+G, int8s)
            const colorInfoEntry = mnIfd.get(0x0222);
            if (colorInfoEntry && colorInfoEntry.count >= 18) {
              const ciSlice = resolveEntrySlice(app1, colorInfoEntry, 0);
              if (ciSlice && ciSlice.byteLen >= 18) {
                const rawAb = view.getInt8(ciSlice.start + 16);
                const rawGm = view.getInt8(ciSlice.start + 17);
                wbShift = exifPentaxWbShiftToColorful(rawAb, rawGm);
              }
            }
          } else if (matchesAscii(app1, mnOff, 'FUJIFILM') && mnOff + 12 <= app1.length) {
            // 2. Fujifilm MakerNote: "FUJIFILM" + uint32le IFD offset relative to mnOff
            makerNoteBrand = 'fujifilm';
            const relIfdOff = view.getUint32(mnOff + 8, true);
            const fujiIfdOff = mnOff + relIfdOff;
            const fujiIfd = readIfd(view, app1, fujiIfdOff, true, visited, 2);

            const fujiWbCode = readSingleNumber(view, app1, fujiIfd.get(0x1002), true, mnOff);
            if (fujiWbCode !== null && fujiWbCode in FUJI_WB_CODES) {
              wbMode = FUJI_WB_CODES[fujiWbCode];
            }

            const fujiFineTune = readNumberArray(view, app1, fujiIfd.get(0x100a), true, mnOff);
            if (fujiFineTune && fujiFineTune.length >= 2) {
              const parsed = parseExifFujiWbFineTune([fujiFineTune[0], fujiFineTune[1]], 'auto');
              if (parsed) {
                wbShift = { a: parsed.r, g: parsed.b };
              }
            }

            const fujiFilmCode = readSingleNumber(view, app1, fujiIfd.get(0x1401), true, mnOff);
            if (fujiFilmCode !== null && fujiFilmCode in FUJI_FILM_MODES) {
              lookEffect = FUJI_FILM_MODES[fujiFilmCode];
            }

            const fujiSatCode = readSingleNumber(view, app1, fujiIfd.get(0x1003), true, mnOff);
            if (fujiSatCode !== null) {
              if (fujiSatCode in FUJI_SATURATION_CODES) {
                saturation = FUJI_SATURATION_CODES[fujiSatCode];
              } else if (fujiSatCode >= 0x300 && fujiSatCode <= 0x303) {
                lookEffect = 'Monochrome';
                if (fujiSatCode === 0x301) filterEffect = 'Red';
                else if (fujiSatCode === 0x302) filterEffect = 'Yellow';
                else if (fujiSatCode === 0x303) filterEffect = 'Green';
              } else if (fujiSatCode === 0x310) {
                lookEffect = 'Sepia';
              } else if (fujiSatCode >= 0x500 && fujiSatCode <= 0x503) {
                lookEffect = 'ACROS';
                if (fujiSatCode === 0x501) filterEffect = 'Red';
                else if (fujiSatCode === 0x502) filterEffect = 'Yellow';
                else if (fujiSatCode === 0x503) filterEffect = 'Green';
              }
            }
          }
        }
      }
    }

    const ev100 = estimateEv100(fNumber, exposureTime, iso);
    const normalizedWb = normalizeWbMode(wbMode);
    const lightingRegime = classifyLightingRegime(ev100, {
      flashFired,
      wbMode: normalizedWb,
    });
    const detectedCamera = detectCameraId(make, model) ??
      (makerNoteBrand === 'ricoh' ? 'ricoh-gr4' : makerNoteBrand === 'fujifilm' ? 'fuji-x' : null);

    return {
      hasExif: true,
      make,
      model,
      detectedCamera,
      dateTime: formatExifDateTime(dateTime),
      exposureTime,
      fNumber,
      iso,
      exposureBias,
      flashFired,
      ev100,
      lightingRegime,
      wbMode: normalizedWb,
      wbShift,
      lookEffect,
      saturation,
      contrast,
      sharpness,
      hue,
      highLowKey,
      filterEffect,
      makerNoteBrand,
    };
  } catch {
    return emptyExif();
  }
}

function clampToRange(value: number, range: NumericRange): number {
  const clamped = Math.max(range.min, Math.min(range.max, value));
  if (range.step === 1) return Math.round(clamped);
  return Math.round(clamped * 10) / 10;
}

function mapWbModeForCamera(wbMode: string, targetCamera: CameraId): string | null {
  const cam = CAMERAS[targetCamera];
  if (cam.wbModes.includes(wbMode)) return wbMode;

  if (cam.brand === 'ricoh') {
    if (wbMode === 'Kelvin') return 'Color Temp';
    if (wbMode === 'Incandescent') return 'Tungsten';
    if (wbMode === 'Auto Ambience Priority') return 'Auto Warmth Priority';
    if (wbMode === 'Fluorescent 1') return 'Fluorescent D';
    if (wbMode === 'Fluorescent 2') return 'Fluorescent N';
    if (wbMode === 'Fluorescent 3') return 'Fluorescent W';
  } else {
    if (wbMode === 'Color Temp') return 'Kelvin';
    if (wbMode === 'Tungsten') return 'Incandescent';
    if (wbMode === 'Auto Warmth Priority') return 'Auto Ambience Priority';
    if (wbMode === 'Cloudy') return 'Shade';
    if (wbMode === 'Fluorescent D') return 'Fluorescent 1';
    if (wbMode === 'Fluorescent N') return 'Fluorescent 2';
    if (wbMode === 'Fluorescent W' || wbMode === 'Fluorescent L') return 'Fluorescent 3';
  }
  return null;
}

export function formatExposureTime(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds >= 0.5) return `${Math.round(seconds * 10) / 10}s`;
  return `1/${Math.max(1, Math.round(1 / seconds))}s`;
}

export function formatExifSummaryBar(exif: ParsedJpegExif): string {
  const parts: string[] = [];
  if (exif.model) parts.push(exif.model);
  else if (exif.make) parts.push(exif.make);
  if (exif.fNumber !== null) parts.push(`f/${exif.fNumber}`);
  const shutter = formatExposureTime(exif.exposureTime);
  if (shutter) parts.push(shutter);
  if (exif.iso !== null) parts.push(`ISO ${exif.iso}`);
  if (exif.ev100 !== null) parts.push(`EV ${exif.ev100.toFixed(1)}`);
  if (exif.lookEffect) parts.push(exif.lookEffect);
  if (exif.wbMode) parts.push(exif.wbMode);
  return parts.join(' · ');
}

/**
 * Apply extracted EXIF / MakerNote look & WB metadata onto the active draft recipe.
 * Always validates via `validateRecipeV1` so the returned draft stays 100% valid.
 */
export function exifToRecipePatch(
  exif: ParsedJpegExif,
  currentRecipe: RecipeV1,
): ExifRecipePatchResult {
  if (!exif.hasExif) {
    return {
      recipe: currentRecipe,
      changed: false,
      appliedFields: [],
      summary: 'No EXIF metadata detected in this file.',
    };
  }

  const targetCamera: CameraId = exif.detectedCamera ?? currentRecipe.camera;
  const targetDef = CAMERAS[targetCamera];
  const appliedFields: string[] = [];

  const nextLook: RecipeV1['look'] = { ...currentRecipe.look };
  const nextWb: RecipeV1['wb'] = {
    mode: currentRecipe.wb.mode,
    kelvin: currentRecipe.wb.kelvin,
    shift: { ...currentRecipe.wb.shift },
  };

  if (targetCamera !== currentRecipe.camera) {
    appliedFields.push(`camera=${targetDef.shortLabel}`);
    // Ensure existing look & WB stay valid if switching camera body
    if (!targetDef.effects.includes(nextLook.effect)) {
      nextLook.effect = targetDef.effects[0];
    }
    if (!targetDef.wbModes.includes(nextWb.mode)) {
      nextWb.mode = mapWbModeForCamera(nextWb.mode, targetCamera) ?? 'Auto';
    }
    if (!targetDef.supportsGrain || !targetDef.grainOptions.includes(nextLook.grain)) {
      nextLook.grain = 'Off';
    }
    if (!targetDef.supportsChromeEffect) nextLook.chromeEffect = 'Off';
    if (!targetDef.supportsChromeBlue) nextLook.chromeBlue = 'Off';
    if (!targetDef.lookRanges.hue) nextLook.hue = 0;
    if (!targetDef.lookRanges.highLowKey) nextLook.highLowKey = 0;
    if (!targetDef.lookRanges.shading) nextLook.shading = 0;
    if (!targetDef.dynamicRangeOptions.includes(nextLook.dynamicRange)) {
      nextLook.dynamicRange = targetDef.dynamicRangeOptions[0] ?? 'Off';
    }
    nextWb.shift = {
      a: clampToRange(nextWb.shift.a, targetDef.wbShiftRange.a),
      g: clampToRange(nextWb.shift.g, targetDef.wbShiftRange.g),
    };
  }

  if (exif.lookEffect && targetDef.effects.includes(exif.lookEffect)) {
    nextLook.effect = exif.lookEffect;
    appliedFields.push(`effect=${exif.lookEffect}`);
  }

  if (exif.wbMode) {
    const mappedWb = mapWbModeForCamera(exif.wbMode, targetCamera);
    if (mappedWb) {
      nextWb.mode = mappedWb;
      const needsKelvin = mappedWb === 'Color Temp' || mappedWb === 'Kelvin';
      nextWb.kelvin = needsKelvin ? (nextWb.kelvin ?? 5600) : null;
      appliedFields.push(`wb=${mappedWb}`);
    }
  }

  if (exif.wbShift) {
    nextWb.shift = {
      a: clampToRange(exif.wbShift.a, targetDef.wbShiftRange.a),
      g: clampToRange(exif.wbShift.g, targetDef.wbShiftRange.g),
    };
    appliedFields.push(
      `shift=${targetDef.wbShiftLabels.aPositive}/${targetDef.wbShiftLabels.aNegative}:${nextWb.shift.a},${targetDef.wbShiftLabels.gPositive}/${targetDef.wbShiftLabels.gNegative}:${nextWb.shift.g}`,
    );
  }

  if (exif.saturation !== null) {
    nextLook.saturation = clampToRange(exif.saturation, targetDef.lookRanges.saturation);
    appliedFields.push(`saturation=${nextLook.saturation}`);
  }
  if (exif.contrast !== null) {
    nextLook.contrast = clampToRange(exif.contrast, targetDef.lookRanges.contrast);
    appliedFields.push(`contrast=${nextLook.contrast}`);
  }
  if (exif.sharpness !== null) {
    nextLook.sharpness = clampToRange(exif.sharpness, targetDef.lookRanges.sharpness);
    appliedFields.push(`sharpness=${nextLook.sharpness}`);
  }
  if (exif.hue !== null && targetDef.lookRanges.hue) {
    nextLook.hue = clampToRange(exif.hue, targetDef.lookRanges.hue);
    appliedFields.push(`hue=${nextLook.hue}`);
  }
  if (exif.highLowKey !== null && targetDef.lookRanges.highLowKey) {
    nextLook.highLowKey = clampToRange(exif.highLowKey, targetDef.lookRanges.highLowKey);
    appliedFields.push(`key=${nextLook.highLowKey}`);
  }
  if (exif.exposureBias !== null) {
    nextLook.exposureBias = clampToRange(exif.exposureBias, targetDef.lookRanges.exposureBias);
    appliedFields.push(`exposureBias=${nextLook.exposureBias}`);
  }
  if (exif.filterEffect !== null) {
    nextLook.filterEffect = exif.filterEffect;
    appliedFields.push(`filter=${exif.filterEffect}`);
  }

  // Clamp remaining sliders to target camera bounds
  nextLook.contrastHighlight = clampToRange(nextLook.contrastHighlight, targetDef.lookRanges.contrastHighlight);
  nextLook.contrastShadow = clampToRange(nextLook.contrastShadow, targetDef.lookRanges.contrastShadow);
  nextLook.clarity = clampToRange(nextLook.clarity, targetDef.lookRanges.clarity);

  const candidate: RecipeV1 = {
    ...currentRecipe,
    camera: targetCamera,
    look: nextLook,
    wb: nextWb,
  };

  const validated = validateRecipeV1(candidate);
  if (!validated.ok) {
    return {
      recipe: currentRecipe,
      changed: false,
      appliedFields: [],
      summary: `EXIF could not be applied cleanly: ${validated.errors[0] ?? 'validation failed'}`,
    };
  }

  const changed = appliedFields.length > 0;
  return {
    recipe: validated.recipe,
    changed,
    appliedFields,
    summary: changed
      ? `Applied photo EXIF (${appliedFields.join(', ')})`
      : 'Photo EXIF detected, but no compatible recipe parameters were found.',
  };
}
