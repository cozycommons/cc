import { CAMERAS, type RecipeV1 } from './recipeV1.ts';

// Ricoh GR IV BLE GATT UUIDs (Shooting service + device name registration)
export const GR4_BLE_SHOOTING_SERVICE = '9f00f387-8345-4bbc-8b92-b87b52e3091a';
export const GR4_BLE_CONTROL_SERVICE = 'fe3a32f8-a189-42de-a391-bc81ae4daa76';
export const GR4_BLE_DEVICE_NAME = 'fe3a32f8-a189-42de-a391-bc81ae4daa76';
export const GR4_BLE_WHITE_BALANCE = '2361f4ff-2c7e-4fc5-876b-f9b0efbc06fd';

export type Gr4BleSlotNumber = 1 | 2 | 3;

export const GR4_BLE_SLOT_NAMES: Readonly<Record<Gr4BleSlotNumber, string>> = {
  1: '30adb439-1bc0-4b8e-9c8b-2bd1892ad6b0',
  2: 'e799198f-cf3f-4650-9373-b15dda1b618c',
  3: 'df77dd09-0a48-44aa-9664-2116d03b6fd7',
};

export const GR4_BLE_SLOT_DATA: Readonly<Record<Gr4BleSlotNumber, string>> = {
  1: '3e0673e0-1c7b-4f97-8ca6-5c2c8bc56680',
  2: '0936b04c-7269-4cef-9f34-07217d40cc55',
  3: 'cd879e7a-ab9f-4c58-90ed-689bae67ef8e',
};

export const GR4_BLE_NAME_SIZE = 32;
export const GR4_BLE_DATA_SIZE = 56;
export const GR4_BLE_CLIENT_NAME = 'colorful-web';

export const GR4_BLE_LOOK_IDS: Readonly<Record<string, number>> = {
  Standard: 0,
  Vivid: 1,
  Monotone: 2,
  'Soft Monotone': 3,
  'Hard Monotone': 4,
  'Hi-Contrast B&W': 5,
  'Positive Film': 6,
  'Bleach Bypass': 7,
  Retro: 8,
  'HDR Tone': 9,
  'Negative Film': 13,
  'Cinema (Yellow)': 14,
  'Cinema (Green)': 15,
  'Cross Processing': 16,
};

const LOOK_NAME_BY_ID = new Map<number, string>(
  Object.entries(GR4_BLE_LOOK_IDS).map(([name, id]) => [id, name]),
);

export const GR4_BLE_SLIDER_PIDS: Readonly<Record<string, number>> = {
  saturation: 0,
  hue: 1,
  highLowKey: 2,
  contrast: 3,
  contrastHighlight: 4,
  contrastShadow: 5,
  sharpness: 6,
  shading: 19,
  clarity: 20,
};

const PID_GRAIN = 21;
const PID_GRAIN_SIZE = 22;
const PID_GRAIN_STRENGTH = 23;

const COLOR_PIDS = [0, 1, 2, 3, 4, 5, 6, 19, 20] as const;
const MONO_PIDS = [2, 3, 4, 5, 6, 7, 19, 20, 21, 22, 23] as const;
const FILTER_PIDS = [12, 13, 14, 15, 16, 17, 18] as const;
const GRAIN_PIDS = [PID_GRAIN, PID_GRAIN_SIZE, PID_GRAIN_STRENGTH] as const;

export const GR4_BLE_LOOK_PARAMS: Readonly<Record<number, readonly number[]>> = {
  0: COLOR_PIDS,
  1: COLOR_PIDS,
  2: [...MONO_PIDS, ...FILTER_PIDS],
  3: [...new Set([...MONO_PIDS, ...FILTER_PIDS])].filter((p) => p !== 20).sort((a, b) => a - b),
  4: MONO_PIDS,
  5: [...MONO_PIDS, ...FILTER_PIDS],
  6: [...COLOR_PIDS, ...GRAIN_PIDS],
  7: [...COLOR_PIDS, 9],
  8: [...COLOR_PIDS, 10],
  9: [0, 1, 11, 24],
  13: [...COLOR_PIDS, ...GRAIN_PIDS],
  14: [...COLOR_PIDS, 8, ...GRAIN_PIDS],
  15: [...COLOR_PIDS, 8, ...GRAIN_PIDS],
  16: [...COLOR_PIDS, 25],
};

const TONING_SPECS: Readonly<Record<number, readonly [number, readonly string[]]>> = {
  2: [7, ['off', 'sepia', 'red', 'green', 'blue', 'purple']],
  3: [7, ['off', 'sepia', 'red', 'green', 'blue', 'purple']],
  4: [7, ['off', 'sepia', 'red', 'green', 'blue', 'purple']],
  5: [7, ['off', 'sepia', 'red', 'green', 'blue', 'purple']],
  7: [9, ['normal', 'cool', 'warm']],
  9: [11, ['off', 'bw', 'sepia']],
  14: [8, ['low', 'mid', 'high']],
  15: [8, ['low', 'mid', 'high']],
  16: [25, ['basic', 'magenta', 'yellow']],
};

export const GR4_BLE_WB_VALUES: Readonly<Record<string, number>> = {
  Auto: 0,
  Daylight: 1,
  Shade: 2,
  Cloudy: 3,
  Tungsten: 4,
  'Color Temp': 10,
  'Color Temperature': 10,
  CTE: 16,
};

const WB_NAME_BY_VALUE = new Map<number, string>([
  [0, 'Auto'],
  [1, 'Daylight'],
  [2, 'Shade'],
  [3, 'Cloudy'],
  [4, 'Tungsten'],
  [10, 'Color Temp'],
  [16, 'CTE'],
]);

export const GR4_BLE_PARAM_LABELS: Readonly<Record<number, string>> = {
  0: 'Saturation',
  1: 'Hue',
  2: 'High/Low Key',
  3: 'Contrast',
  4: 'Contrast (Highlight)',
  5: 'Contrast (Shadow)',
  6: 'Sharpness',
  7: 'Monotone Toning',
  8: 'Cinema Toning',
  9: 'Bleach Bypass Toning',
  10: 'Retro Toning',
  11: 'HDR Toning',
  12: 'Filter Effect',
  19: 'Shading',
  20: 'Clarity',
  21: 'Grain',
  22: 'Grain Size',
  23: 'Grain Strength',
  24: 'HDR Intensity',
  25: 'Cross Process Toning',
};

export class Gr4BleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Gr4BleError';
  }
}

export interface DecodedGr4BleSlot {
  readonly number: Gr4BleSlotNumber;
  readonly name: string;
  readonly lookId: number;
  readonly look: string;
  readonly params: Readonly<Record<number, number>>;
}

export interface EncodedGr4BleSlot {
  readonly data: Uint8Array;
  readonly name: Uint8Array;
  readonly hex: string;
  readonly lookId: number;
  readonly paramCount: number;
  readonly skipped: readonly string[];
}

export interface Gr4BleWbPlan {
  readonly wbByte: number | null;
  readonly manualSteps: readonly string[];
}

export function encodeGr4BleName(name: string): Uint8Array {
  const ascii = [...name]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code <= 0x7e;
    })
    .join('')
    .slice(0, GR4_BLE_NAME_SIZE - 1);

  const out = new Uint8Array(GR4_BLE_NAME_SIZE);
  for (let i = 0; i < ascii.length; i += 1) {
    out[i] = ascii.charCodeAt(i) & 0x7f;
  }
  return out;
}

export function decodeGr4BleName(bytes: Uint8Array): string {
  let end = bytes.length;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0) {
      end = i;
      break;
    }
  }
  let out = '';
  for (let i = 0; i < end; i += 1) {
    const b = bytes[i];
    out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '?';
  }
  return out.trim();
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Gr4BleError('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function encodeGr4BleSlot(recipe: RecipeV1): EncodedGr4BleSlot {
  if (recipe.camera !== 'ricoh-gr4') {
    throw new Gr4BleError(`"${recipe.name}" targets ${CAMERAS[recipe.camera].label}; BLE slots require Ricoh GR IV.`);
  }
  const lookId = GR4_BLE_LOOK_IDS[recipe.look.effect];
  if (lookId === undefined) {
    throw new Gr4BleError(`Unsupported GR IV Image Control "${recipe.look.effect}"`);
  }
  const allowedPids = GR4_BLE_LOOK_PARAMS[lookId];
  if (!allowedPids) {
    throw new Gr4BleError(`No BLE parameter table for look ID ${lookId}`);
  }

  const params = new Map<number, number>();
  for (const pid of allowedPids) {
    params.set(pid, 0);
  }
  const skipped: string[] = [];

  const sliderValues: Readonly<Record<string, number>> = {
    saturation: recipe.look.saturation,
    hue: recipe.look.hue,
    highLowKey: recipe.look.highLowKey,
    contrast: recipe.look.contrast,
    contrastHighlight: recipe.look.contrastHighlight,
    contrastShadow: recipe.look.contrastShadow,
    sharpness: recipe.look.sharpness,
    shading: recipe.look.shading,
    clarity: recipe.look.clarity,
  };

  for (const [key, pid] of Object.entries(GR4_BLE_SLIDER_PIDS)) {
    const val = Math.round(sliderValues[key] ?? 0);
    if (params.has(pid)) {
      params.set(pid, Math.max(-4, Math.min(4, val)));
    } else if (val !== 0) {
      skipped.push(`${key} (${val > 0 ? `+${val}` : val}) not supported by ${recipe.look.effect}`);
    }
  }

  if (recipe.look.grain !== 'Off') {
    if (params.has(PID_GRAIN)) {
      params.set(PID_GRAIN, 1);
      const strengthIdx = recipe.look.grain.startsWith('Strong') ? 2 : recipe.look.grain === 'Medium' ? 1 : 0;
      const sizeIdx = recipe.look.grain.includes('Large') ? 2 : recipe.look.grain === 'Medium' ? 1 : 0;
      if (params.has(PID_GRAIN_STRENGTH)) params.set(PID_GRAIN_STRENGTH, strengthIdx);
      if (params.has(PID_GRAIN_SIZE)) params.set(PID_GRAIN_SIZE, sizeIdx);
    } else {
      skipped.push(`grain (${recipe.look.grain}) not supported by ${recipe.look.effect}`);
    }
  }

  if (recipe.look.toning !== 'Off') {
    const lower = recipe.look.toning.toLowerCase();
    const spec = TONING_SPECS[lookId];
    if (spec) {
      const [pid, values] = spec;
      const aliasMap: Record<string, string> = {
        warm: lookId === 7 ? 'warm' : 'sepia',
        cool: lookId === 7 ? 'cool' : 'blue',
        magenta: lookId === 16 ? 'magenta' : 'purple',
      };
      const normalized = aliasMap[lower] ?? lower;
      const idx = values.indexOf(normalized);
      if (idx >= 0) {
        params.set(pid, idx);
      } else {
        skipped.push(`toning ${recipe.look.toning}`);
      }
    } else {
      skipped.push(`toning ${recipe.look.toning}`);
    }
  }

  if (recipe.look.filterEffect !== 'Off') {
    skipped.push(`filter effect ${recipe.look.filterEffect} (set via camera menu)`);
  }
  if (recipe.look.exposureBias !== 0) {
    skipped.push(`exposure bias ${recipe.look.exposureBias > 0 ? '+' : ''}${recipe.look.exposureBias.toFixed(1)} EV (dial on camera)`);
  }

  const sortedEntries = [...params.entries()].sort(([a], [b]) => a - b);
  const data = new Uint8Array(GR4_BLE_DATA_SIZE);
  data[0] = 1;
  data[1] = 0;
  data[2] = lookId & 0xff;
  data[3] = sortedEntries.length & 0xff;

  let offset = 4;
  for (const [pid, val] of sortedEntries) {
    if (offset + 2 > GR4_BLE_DATA_SIZE) {
      throw new Gr4BleError('BLE slot payload exceeds 56 bytes');
    }
    data[offset] = pid & 0xff;
    data[offset + 1] = val < 0 ? (256 + val) & 0xff : val & 0xff;
    offset += 2;
  }

  return {
    data,
    name: encodeGr4BleName(recipe.name),
    hex: bytesToHex(data),
    lookId,
    paramCount: sortedEntries.length,
    skipped,
  };
}

export function decodeGr4BleSlot(
  slotNumber: Gr4BleSlotNumber,
  nameBytes: Uint8Array,
  dataBytes: Uint8Array,
): DecodedGr4BleSlot {
  if (dataBytes.length < 4 || dataBytes[0] !== 1) {
    throw new Gr4BleError(`Slot ${slotNumber}: unrecognized header ${bytesToHex(dataBytes.slice(0, 4))}`);
  }
  const lookId = dataBytes[2];
  const count = dataBytes[3];
  const end = Math.min(dataBytes.length, 4 + count * 2);
  const params: Record<number, number> = {};
  for (let i = 4; i + 1 < end; i += 2) {
    const pid = dataBytes[i];
    const raw = dataBytes[i + 1];
    params[pid] = raw >= 128 ? raw - 256 : raw;
  }
  return {
    number: slotNumber,
    name: decodeGr4BleName(nameBytes),
    lookId,
    look: LOOK_NAME_BY_ID.get(lookId) ?? `Look #${lookId}`,
    params,
  };
}

export function encodeGr4BleWhiteBalance(recipe: RecipeV1): Gr4BleWbPlan {
  const wbByte = GR4_BLE_WB_VALUES[recipe.wb.mode] ?? null;
  const manualSteps: string[] = [];

  if (wbByte === null) {
    manualSteps.push(`Set White Balance mode to ${recipe.wb.mode}`);
  }
  if (recipe.wb.kelvin !== null) {
    manualSteps.push(`Dial Color Temperature to ${recipe.wb.kelvin}K`);
  }
  const { a, g } = recipe.wb.shift;
  if (a !== 0 || g !== 0) {
    const aText = a === 0 ? '0' : a > 0 ? `A${a}` : `B${Math.abs(a)}`;
    const gText = g === 0 ? '0' : g > 0 ? `M${g}` : `G${Math.abs(g)}`;
    manualSteps.push(`Set WB shift to ${aText} / ${gText} (BLE only writes WB mode)`);
  }
  return { wbByte, manualSteps };
}

export function describeGr4BleWbByte(wbByte: number): string {
  return WB_NAME_BY_VALUE.get(wbByte) ?? `Mode #${wbByte}`;
}

export function trimTrailingZeros(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) {
    end -= 1;
  }
  return bytes.slice(0, end);
}

export function verifyGr4BleReadback(expected: Uint8Array, actual: Uint8Array): {
  readonly ok: boolean;
  readonly expectedHex: string;
  readonly actualHex: string;
} {
  const expTrimmed = trimTrailingZeros(expected);
  const actTrimmed = trimTrailingZeros(actual);
  const ok =
    expTrimmed.length === actTrimmed.length &&
    expTrimmed.every((byte, idx) => byte === actTrimmed[idx]);
  return {
    ok,
    expectedHex: bytesToHex(expected),
    actualHex: bytesToHex(actual),
  };
}
