import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyLightingRegime,
  estimateEv100,
  exifToRecipePatch,
  formatExifSummaryBar,
  normalizeWbMode,
  parseJpegExif,
} from '../src/core/exifReader.ts';
import { STARTER_RECIPES, validateRecipeV1, type RecipeV1 } from '../src/core/recipeV1.ts';
import { StudioPreview } from '../frontend/src/components/StudioPreview.tsx';
import { createDomHarness, type MountedHarness } from './domHarness.ts';

let harness: MountedHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.unmount();
    harness = null;
  }
});

interface TiffEntrySpec {
  readonly tag: number;
  readonly type: number;
  readonly count: number;
  readonly rawData: Uint8Array;
}

function writeAsciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length + 1);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0x7f;
  }
  out[text.length] = 0;
  return out;
}

function u16Bytes(val: number, littleEndian: boolean): Uint8Array {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, val, littleEndian);
  return buf;
}

function u32Bytes(val: number, littleEndian: boolean): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, val, littleEndian);
  return buf;
}

function i16PairBytes(a: number, b: number, littleEndian: boolean): Uint8Array {
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  view.setInt16(0, a, littleEndian);
  view.setInt16(2, b, littleEndian);
  return buf;
}

function i32PairBytes(a: number, b: number, littleEndian: boolean): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setInt32(0, a, littleEndian);
  view.setInt32(4, b, littleEndian);
  return buf;
}

function rationalBytes(num: number, den: number, littleEndian: boolean, signed = false): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  if (signed) {
    view.setInt32(0, num, littleEndian);
    view.setInt32(4, den, littleEndian);
  } else {
    view.setUint32(0, num, littleEndian);
    view.setUint32(4, den, littleEndian);
  }
  return buf;
}

function writeIfdBlock(
  buf: Uint8Array,
  view: DataView,
  ifdOffset: number,
  entries: readonly TiffEntrySpec[],
  littleEndian: boolean,
  dataCursor: { offset: number },
  offsetBase = 0,
): void {
  view.setUint16(ifdOffset, entries.length, littleEndian);
  let pos = ifdOffset + 2;
  for (const entry of entries) {
    view.setUint16(pos, entry.tag, littleEndian);
    view.setUint16(pos + 2, entry.type, littleEndian);
    view.setUint32(pos + 4, entry.count, littleEndian);
    if (entry.rawData.length <= 4) {
      buf.set(entry.rawData, pos + 8);
    } else {
      const target = dataCursor.offset;
      buf.set(entry.rawData, target);
      view.setUint32(pos + 8, target - offsetBase, littleEndian);
      dataCursor.offset += entry.rawData.length + (entry.rawData.length % 2);
    }
    pos += 12;
  }
  view.setUint32(pos, 0, littleEndian);
}

function wrapTiffAsJpeg(tiff: Uint8Array): Uint8Array {
  const exifHeader = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // Exif\0\0
  const segLen = 2 + exifHeader.length + tiff.length;
  const out = new Uint8Array(2 + 2 + segLen + 2);
  let p = 0;
  out[p++] = 0xff;
  out[p++] = 0xd8; // SOI
  out[p++] = 0xff;
  out[p++] = 0xe1; // APP1
  out[p++] = (segLen >> 8) & 0xff;
  out[p++] = segLen & 0xff;
  out.set(exifHeader, p);
  p += exifHeader.length;
  out.set(tiff, p);
  p += tiff.length;
  out[p++] = 0xff;
  out[p++] = 0xd9; // EOI
  return out;
}

function buildRicohSyntheticJpeg(options: {
  readonly littleEndian?: boolean;
  readonly headerKind?: 'RICOH' | 'AOC';
  readonly model?: string;
  readonly wbCode?: number;
  readonly imageToneCode?: number;
  readonly exifAb?: number;
  readonly exifGm?: number;
} = {}): Uint8Array {
  const le = options.littleEndian ?? true;
  const headerKind = options.headerKind ?? 'RICOH';
  const tiff = new Uint8Array(1024);
  const view = new DataView(tiff.buffer);

  // TIFF header
  tiff[0] = le ? 0x49 : 0x4d;
  tiff[1] = le ? 0x49 : 0x4d;
  view.setUint16(2, 42, le);
  view.setUint32(4, 8, le); // IFD0 at 8

  const exifIfdOff = 120;
  const mnOff = 320;
  const cursor = { offset: 640 };

  const makeBytes = writeAsciiBytes('RICOH IMAGING COMPANY, LTD.');
  const modelBytes = writeAsciiBytes(options.model ?? 'RICOH GR IV');
  writeIfdBlock(
    tiff,
    view,
    8,
    [
      { tag: 0x010f, type: 2, count: makeBytes.length, rawData: makeBytes },
      { tag: 0x0110, type: 2, count: modelBytes.length, rawData: modelBytes },
      { tag: 0x8769, type: 4, count: 1, rawData: u32Bytes(exifIfdOff, le) },
    ],
    le,
    cursor,
  );

  // ColorInfo 20-byte buffer: byte 16 = WBShiftAB (+Blue), byte 17 = WBShiftGM (+Green)
  const colorInfo = new Uint8Array(20);
  const ciView = new DataView(colorInfo.buffer);
  ciView.setInt8(16, options.exifAb ?? -3); // -3 in ExifTool (+Blue) => +3 Amber in Colorful!
  ciView.setInt8(17, options.exifGm ?? 2);  // +2 in ExifTool (+Green) => -2 Green (G2) in Colorful!

  // MakerNote header
  let mnIfdOff: number;
  if (headerKind === 'RICOH') {
    const hdr = le ? 'RICOH\0II' : 'RICOH\0MM';
    for (let i = 0; i < hdr.length; i += 1) tiff[mnOff + i] = hdr.charCodeAt(i);
    mnIfdOff = mnOff + 8;
  } else {
    const hdr = le ? 'AOC\0II' : 'AOC\0MM';
    for (let i = 0; i < hdr.length; i += 1) tiff[mnOff + i] = hdr.charCodeAt(i);
    mnIfdOff = mnOff + 6;
  }

  writeIfdBlock(
    tiff,
    view,
    mnIfdOff,
    [
      { tag: 0x0019, type: 3, count: 1, rawData: u16Bytes(options.wbCode ?? 1, le) }, // Daylight
      { tag: 0x001f, type: 3, count: 1, rawData: u16Bytes(4, le) }, // Saturation +1
      { tag: 0x0020, type: 3, count: 1, rawData: u16Bytes(2, le) }, // Contrast +2
      { tag: 0x0021, type: 3, count: 1, rawData: u16Bytes(3, le) }, // Sharpness -1
      { tag: 0x004f, type: 3, count: 1, rawData: u16Bytes(options.imageToneCode ?? 256 + 6, le) }, // Positive Film
      { tag: 0x0067, type: 3, count: 1, rawData: u16Bytes(0, le) }, // Hue -2
      { tag: 0x006c, type: 8, count: 2, rawData: i16PairBytes(1, 0, le) }, // High/Low Key +1
      { tag: 0x0222, type: 7, count: colorInfo.length, rawData: colorInfo },
    ],
    le,
    cursor,
  );

  // ExifIFD
  const dtBytes = writeAsciiBytes('2026:05:10 14:30:00');
  const mnPlaceholder = new Uint8Array(4);
  new DataView(mnPlaceholder.buffer).setUint32(0, mnOff, le);
  writeIfdBlock(
    tiff,
    view,
    exifIfdOff,
    [
      { tag: 0x829a, type: 5, count: 1, rawData: rationalBytes(1, 500, le) }, // 1/500s
      { tag: 0x829d, type: 5, count: 1, rawData: rationalBytes(28, 10, le) }, // f/2.8
      { tag: 0x8827, type: 3, count: 1, rawData: u16Bytes(100, le) },        // ISO 100 -> EV100 = 11.9
      { tag: 0x9003, type: 2, count: dtBytes.length, rawData: dtBytes },
      { tag: 0x9204, type: 10, count: 1, rawData: rationalBytes(-3, 10, le, true) }, // -0.3 EV
      { tag: 0x9209, type: 3, count: 1, rawData: u16Bytes(0x10, le) },      // Flash did not fire
      { tag: 0xa403, type: 3, count: 1, rawData: u16Bytes(1, le) },
    ],
    le,
    cursor,
  );
  // Manually append MakerNote pointer (0x927C) with count=240 and valueOffset=mnOff
  const exifCount = view.getUint16(exifIfdOff, le);
  view.setUint16(exifIfdOff, exifCount + 1, le);
  const mnEntryPos = exifIfdOff + 2 + exifCount * 12;
  view.setUint16(mnEntryPos, 0x927c, le);
  view.setUint16(mnEntryPos + 2, 7, le); // UNDEFINED
  view.setUint32(mnEntryPos + 4, 240, le);
  view.setUint32(mnEntryPos + 8, mnOff, le);

  return wrapTiffAsJpeg(tiff.subarray(0, cursor.offset));
}

function buildFujiSyntheticJpeg(options?: {
  readonly model?: string;
  readonly filmModeCode?: number;
  readonly wbCode?: number;
  readonly satCode?: number;
}): Uint8Array {
  const tiff = new Uint8Array(1024);
  const view = new DataView(tiff.buffer);

  tiff[0] = 0x49;
  tiff[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);

  const exifIfdOff = 120;
  const mnOff = 320;
  const cursor = { offset: 720 };

  const makeBytes = writeAsciiBytes('FUJIFILM');
  const modelBytes = writeAsciiBytes(options?.model ?? 'X100V');
  writeIfdBlock(
    tiff,
    view,
    8,
    [
      { tag: 0x010f, type: 2, count: makeBytes.length, rawData: makeBytes },
      { tag: 0x0110, type: 2, count: modelBytes.length, rawData: modelBytes },
      { tag: 0x8769, type: 4, count: 1, rawData: u32Bytes(exifIfdOff, true) },
    ],
    true,
    cursor,
  );

  // Fujifilm MakerNote: "FUJIFILM" + uint32le(12), offsets relative to mnOff
  const fujiHdr = 'FUJIFILM';
  for (let i = 0; i < fujiHdr.length; i += 1) tiff[mnOff + i] = fujiHdr.charCodeAt(i);
  view.setUint32(mnOff + 8, 12, true);

  const fujiCursor = { offset: mnOff + 140 };
  writeIfdBlock(
    tiff,
    view,
    mnOff + 12,
    [
      { tag: 0x1002, type: 3, count: 1, rawData: u16Bytes(options?.wbCode ?? 0x100, true) },       // Daylight
      { tag: 0x1003, type: 3, count: 1, rawData: u16Bytes(options?.satCode ?? 0x180, true) },      // Color -1
      { tag: 0x100a, type: 9, count: 2, rawData: i32PairBytes(40, -60, true) },                    // R+2, B-3
      { tag: 0x1401, type: 3, count: 1, rawData: u16Bytes(options?.filmModeCode ?? 0x600, true) }, // Classic Chrome
    ],
    true,
    fujiCursor,
    mnOff,
  );

  writeIfdBlock(
    tiff,
    view,
    exifIfdOff,
    [
      { tag: 0x829a, type: 5, count: 1, rawData: rationalBytes(1, 125, true) }, // 1/125s
      { tag: 0x829d, type: 5, count: 1, rawData: rationalBytes(20, 10, true) }, // f/2.0
      { tag: 0x8827, type: 3, count: 1, rawData: u16Bytes(400, true) },        // ISO 400 -> EV100 = 7.0
    ],
    true,
    cursor,
  );
  const exifCount = view.getUint16(exifIfdOff, true);
  view.setUint16(exifIfdOff, exifCount + 1, true);
  const mnEntryPos = exifIfdOff + 2 + exifCount * 12;
  view.setUint16(mnEntryPos, 0x927c, true);
  view.setUint16(mnEntryPos + 2, 7, true);
  view.setUint32(mnEntryPos + 4, 240, true);
  view.setUint32(mnEntryPos + 8, mnOff, true);

  return wrapTiffAsJpeg(tiff.subarray(0, Math.max(cursor.offset, fujiCursor.offset)));
}

describe('Pure-TS JPEG EXIF & Ricoh/Fuji MakerNote reader (exifReader.ts)', () => {
  it('parses Ricoh GR IV APP1 EXIF + RICOH\\0 MakerNote and negates +B/+G WB shift via exifWb.ts', () => {
    const jpeg = buildRicohSyntheticJpeg({
      littleEndian: true,
      headerKind: 'RICOH',
      model: 'RICOH GR IV',
      wbCode: 1,
      imageToneCode: 256 + 6, // Positive Film
      exifAb: -4, // ExifTool -4 (+Blue convention) => Colorful +4 (A4)
      exifGm: 3,  // ExifTool +3 (+Green convention) => Colorful -3 (G3)
    });

    const exif = parseJpegExif(jpeg);
    expect(exif.hasExif).toBe(true);
    expect(exif.make).toBe('RICOH IMAGING COMPANY, LTD.');
    expect(exif.model).toBe('RICOH GR IV');
    expect(exif.detectedCamera).toBe('ricoh-gr4');
    expect(exif.makerNoteBrand).toBe('ricoh');
    expect(exif.fNumber).toBe(2.8);
    expect(exif.exposureTime).toBeCloseTo(1 / 500, 6);
    expect(exif.iso).toBe(100);
    expect(exif.exposureBias).toBe(-0.3);
    expect(exif.flashFired).toBe(false);
    expect(exif.ev100).toBe(11.9);
    expect(exif.lightingRegime).toBe('daylight_bright');
    expect(exif.wbMode).toBe('Daylight');
    expect(exif.wbShift).toEqual({ a: 4, g: -3 });
    expect(exif.lookEffect).toBe('Positive Film');
    expect(exif.saturation).toBe(1);
    expect(exif.contrast).toBe(2);
    expect(exif.sharpness).toBe(-1);
    expect(exif.hue).toBe(-2);
    expect(exif.highLowKey).toBe(1);

    const summaryBar = formatExifSummaryBar(exif);
    expect(summaryBar).toContain('RICOH GR IV');
    expect(summaryBar).toContain('f/2.8');
    expect(summaryBar).toContain('1/500s');
    expect(summaryBar).toContain('ISO 100');
    expect(summaryBar).toContain('Positive Film');

    // Patch onto a Fuji starter recipe -> switches cleanly to valid Ricoh GR IV draft
    const patched = exifToRecipePatch(exif, STARTER_RECIPES[2]);
    expect(patched.changed).toBe(true);
    expect(patched.recipe.camera).toBe('ricoh-gr4');
    expect(patched.recipe.look.effect).toBe('Positive Film');
    expect(patched.recipe.wb.shift).toEqual({ a: 4, g: -3 });
    expect(validateRecipeV1(patched.recipe).ok).toBe(true);
  });

  it('parses big-endian (MM) TIFF + AOC\\0 MakerNote cleanly', () => {
    const jpeg = buildRicohSyntheticJpeg({
      littleEndian: false,
      headerKind: 'AOC',
      model: 'RICOH GR III',
      wbCode: 9,              // Cloudy
      imageToneCode: 256 + 13, // Negative Film
      exifAb: 2,              // ExifTool +2 Blue => Colorful -2 (B2)
      exifGm: -5,             // ExifTool -5 Magenta => Colorful +5 (M5)
    });

    const exif = parseJpegExif(jpeg);
    expect(exif.hasExif).toBe(true);
    expect(exif.detectedCamera).toBe('ricoh-gr3');
    expect(exif.wbMode).toBe('Cloudy');
    expect(exif.lookEffect).toBe('Negative Film');
    expect(exif.wbShift).toEqual({ a: -2, g: 5 });
  });

  it('parses Fujifilm FUJIFILM MakerNote (FilmMode, WB, WhiteBalanceFineTune /20, Color)', () => {
    const jpeg = buildFujiSyntheticJpeg();
    const exif = parseJpegExif(jpeg);

    expect(exif.hasExif).toBe(true);
    expect(exif.make).toBe('FUJIFILM');
    expect(exif.model).toBe('X100V');
    expect(exif.detectedCamera).toBe('fuji-x100v');
    expect(exif.makerNoteBrand).toBe('fujifilm');
    expect(exif.lookEffect).toBe('Classic Chrome');
    expect(exif.wbMode).toBe('Daylight');
    expect(exif.wbShift).toEqual({ a: 2, g: -3 });
    expect(exif.saturation).toBe(-1);
    expect(exif.ev100).toBe(7);
    expect(exif.lightingRegime).toBe('indoor_warm');

    const patched = exifToRecipePatch(exif, STARTER_RECIPES[0]);
    expect(patched.changed).toBe(true);
    expect(patched.recipe.camera).toBe('fuji-x100v');
    expect(patched.recipe.look.effect).toBe('Classic Chrome');
    expect(patched.recipe.wb.shift).toEqual({ a: 2, g: -3 });
    expect(validateRecipeV1(patched.recipe).ok).toBe(true);
  });

  it('classifies FUJIFILM X100VI as fuji-x (not fuji-x100v) and preserves REALA ACE', () => {
    const jpeg = buildFujiSyntheticJpeg({
      model: 'X100VI',
      filmModeCode: 0xb00, // REALA ACE
    });
    const exif = parseJpegExif(jpeg);

    expect(exif.hasExif).toBe(true);
    expect(exif.model).toBe('X100VI');
    expect(exif.detectedCamera).toBe('fuji-x');
    expect(exif.lookEffect).toBe('REALA ACE');

    const patched = exifToRecipePatch(exif, STARTER_RECIPES[2]);
    expect(patched.changed).toBe(true);
    expect(patched.recipe.camera).toBe('fuji-x');
    expect(patched.recipe.look.effect).toBe('REALA ACE');
    expect(validateRecipeV1(patched.recipe).ok).toBe(true);
  });

  it('computes EV100, lighting regimes, and WB normalization accurately', () => {
    expect(estimateEv100(8, 1 / 500, 100)).toBe(15);
    expect(estimateEv100(2.8, 1 / 250, 200)).toBe(9.9);
    expect(estimateEv100(0, 1 / 100, 100)).toBeNull();
    expect(estimateEv100(2.8, 0, 100)).toBeNull();

    expect(classifyLightingRegime(12.5)).toBe('daylight_bright');
    expect(classifyLightingRegime(9.5)).toBe('shade_overcast');
    expect(classifyLightingRegime(6.2)).toBe('indoor_warm');
    expect(classifyLightingRegime(1.5)).toBe('night');
    expect(classifyLightingRegime(12, { flashFired: true })).toBe('night');
    expect(classifyLightingRegime(null)).toBe('unknown');

    expect(normalizeWbMode('Color Temperature')).toBe('Color Temp');
    expect(normalizeWbMode('Daylight Fluorescent')).toBe('Fluorescent D');
  });

  it('never throws or infinite-loops on malformed, truncated, zero-length, cyclic, or fuzzed buffers', () => {
    const adversarialBuffers: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0x00, 0x01, 0x02]),
      new Uint8Array([0xff, 0xd8]), // SOI only
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00, 0xff, 0xd9]), // zero-length marker trap!
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0xff, 0xd9]), // length=1 backward-jump trap!
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x45, 0x78]), // truncated huge segLen
      // Valid APP1 Exif header with invalid endian bytes
      wrapTiffAsJpeg(new Uint8Array([0x58, 0x58, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08])),
      // Valid II header with bad TIFF magic
      wrapTiffAsJpeg(new Uint8Array([0x49, 0x49, 0x99, 0x99, 0x08, 0x00, 0x00, 0x00])),
      // Huge IFD entry count (65535) with truncated body
      wrapTiffAsJpeg(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00])),
      // Cyclic ExifIFD pointer pointing right back to IFD0 (offset 8)
      wrapTiffAsJpeg(
        new Uint8Array([
          0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
          0x01, 0x00, // 1 entry
          0x69, 0x87, 0x04, 0x00, 0x01, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, // ExifIFD -> 8
          0x00, 0x00, 0x00, 0x00,
        ]),
      ),
      // Rational with zero denominator
      wrapTiffAsJpeg(
        new Uint8Array([
          0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
          0x01, 0x00,
          0x69, 0x87, 0x04, 0x00, 0x01, 0x00, 0x00, 0x00, 0x1a, 0x00, 0x00, 0x00,
          0x00, 0x00, 0x00, 0x00,
          0x01, 0x00,
          0x9a, 0x82, 0x05, 0x00, 0x01, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00,
          0x00, 0x00, 0x00, 0x00,
          0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // 1 / 0
        ]),
      ),
    ];

    for (const buf of adversarialBuffers) {
      expect(() => parseJpegExif(buf)).not.toThrow();
    }

    // Truncate every prefix of a valid Ricoh JPEG -> never throws
    const validRicoh = buildRicohSyntheticJpeg();
    for (let len = 0; len <= validRicoh.length; len += 17) {
      expect(() => parseJpegExif(validRicoh.subarray(0, len))).not.toThrow();
    }

    // 200 deterministic pseudo-random fuzzed JPEG buffers -> never throws
    let state = 0x12345678;
    const nextByte = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 24) & 0xff;
    };
    for (let i = 0; i < 200; i += 1) {
      const size = 16 + (i % 180);
      const fuzz = new Uint8Array(size);
      fuzz[0] = 0xff;
      fuzz[1] = 0xd8;
      fuzz[2] = 0xff;
      fuzz[3] = 0xe1;
      for (let j = 4; j < size; j += 1) fuzz[j] = nextByte();
      expect(() => parseJpegExif(fuzz)).not.toThrow();
    }
  });

  it('displays EXIF summary bar in StudioPreview after decode succeeds and applies a validated draft patch on click', async () => {
    const jpegBytes = buildRicohSyntheticJpeg({
      model: 'RICOH GR IV',
      wbCode: 1,
      imageToneCode: 256 + 6,
      exifAb: -3,
      exifGm: 1,
    });
    const applied: RecipeV1[] = [];
    const notices: string[] = [];
    const revokedUrls: string[] = [];

    const prevCreateObjUrl = URL.createObjectURL;
    const prevRevokeObjUrl = URL.revokeObjectURL;
    const prevImage = (globalThis as Record<string, unknown>).Image;
    URL.createObjectURL = () => 'blob:synthetic-exif-test';
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };
    (globalThis as Record<string, unknown>).Image = class {
      naturalWidth = 2;
      naturalHeight = 2;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    };

    try {
      harness = createDomHarness();
      const origCreateElement = harness.document.createElement.bind(harness.document);
      harness.document.createElement = (tag: string) => {
        const el = origCreateElement(tag);
        if (tag.toLowerCase() === 'canvas') {
          (el as unknown as { getContext: () => unknown }).getContext = () => ({
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(16) }),
            createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
          });
        }
        return el;
      };

      await harness.render(
        React.createElement(StudioPreview, {
          recipe: STARTER_RECIPES[2],
          onNotify: (msg) => notices.push(msg),
          onApplyExifRecipe: (next) => applied.push(next),
        }),
      );

      const fileInput = harness
        .findByTag('INPUT')
        .find((el) => el.type === 'file' || el.getAttribute('type') === 'file');
      expect(fileInput).toBeDefined();

      const fakeFile = {
        name: 'synthetic-gr4.jpg',
        arrayBuffer: async () =>
          jpegBytes.buffer.slice(jpegBytes.byteOffset, jpegBytes.byteOffset + jpegBytes.byteLength),
      };
      (fileInput as unknown as { files: unknown[] }).files = [fakeFile];

      await React.act(async () => {
        fileInput!.dispatchEvent({
          type: 'change',
          bubbles: true,
          cancelable: true,
          target: fileInput!,
          currentTarget: fileInput!,
          defaultPrevented: false,
          cancelBubble: false,
          returnValue: true,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(revokedUrls).toContain('blob:synthetic-exif-test');
      expect(harness.container.textContent).toContain('RICOH GR IV');
      expect(harness.container.textContent).toContain('Positive Film');
      expect(harness.container.textContent).toContain('Apply Photo EXIF to Draft');

      await harness.clickButton('Apply Photo EXIF to Draft');
      expect(applied).toHaveLength(1);
      expect(applied[0].camera).toBe('ricoh-gr4');
      expect(applied[0].look.effect).toBe('Positive Film');
      expect(applied[0].wb.shift).toEqual({ a: 3, g: -1 });
      expect(validateRecipeV1(applied[0]).ok).toBe(true);
      expect(notices.at(-1)).toContain('Applied photo EXIF');
    } finally {
      URL.createObjectURL = prevCreateObjUrl;
      URL.revokeObjectURL = prevRevokeObjUrl;
      (globalThis as Record<string, unknown>).Image = prevImage;
    }
  });

  it('never shows Apply Photo EXIF to Draft when EXIF parses but image decode fails, and revokes the failed URL', async () => {
    const jpegBytes = buildRicohSyntheticJpeg({ model: 'RICOH GR IV' });
    const notices: string[] = [];
    const revokedUrls: string[] = [];

    const prevCreateObjUrl = URL.createObjectURL;
    const prevRevokeObjUrl = URL.revokeObjectURL;
    const prevImage = (globalThis as Record<string, unknown>).Image;
    URL.createObjectURL = () => 'blob:corrupt-image-body';
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };
    (globalThis as Record<string, unknown>).Image = class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    };

    try {
      harness = createDomHarness();
      await harness.render(
        React.createElement(StudioPreview, {
          recipe: STARTER_RECIPES[2],
          onNotify: (msg) => notices.push(msg),
          onApplyExifRecipe: () => {},
        }),
      );

      const fileInput = harness
        .findByTag('INPUT')
        .find((el) => el.type === 'file' || el.getAttribute('type') === 'file');
      expect(fileInput).toBeDefined();

      const fakeFile = {
        name: 'corrupt-body-with-exif.jpg',
        arrayBuffer: async () =>
          jpegBytes.buffer.slice(jpegBytes.byteOffset, jpegBytes.byteOffset + jpegBytes.byteLength),
      };
      (fileInput as unknown as { files: unknown[] }).files = [fakeFile];

      await React.act(async () => {
        fileInput!.dispatchEvent({
          type: 'change',
          bubbles: true,
          cancelable: true,
          target: fileInput!,
          currentTarget: fileInput!,
          defaultPrevented: false,
          cancelBubble: false,
          returnValue: true,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(revokedUrls).toContain('blob:corrupt-image-body');
      expect(harness.container.textContent).not.toContain('Apply Photo EXIF to Draft');
      expect(harness.container.textContent).not.toContain('RICOH GR IV');
      expect(notices.at(-1)).toContain('Could not decode selected image file');
    } finally {
      URL.createObjectURL = prevCreateObjUrl;
      URL.revokeObjectURL = prevRevokeObjUrl;
      (globalThis as Record<string, unknown>).Image = prevImage;
    }
  });
});
