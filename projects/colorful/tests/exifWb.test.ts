import { describe, expect, it } from 'vitest';
import {
  colorfulWbShiftToExifPentax,
  exifPentaxWbShiftToColorful,
  formatExifFujiWbFineTune,
  parseExifFujiWbFineTune,
  parseExifPentaxWbShift,
} from '../src/core/exifWb.ts';

describe('ExifTool Pentax/Ricoh WB sign converter & Fuji WhiteBalanceFineTune parser', () => {
  it('inverts Pentax.pm:5263-5270 (+B/+G) cleanly to Colorful (+A/+M) and back', () => {
    // ExifTool +4 Blue, +2 Green -> Colorful B4 (-4), G2 (-2)
    expect(exifPentaxWbShiftToColorful(4, 2)).toEqual({ a: -4, g: -2 });
    // ExifTool -6 (Amber 6), -3 (Magenta 3) -> Colorful A6 (+6), M3 (+3)
    expect(exifPentaxWbShiftToColorful(-6, -3)).toEqual({ a: 6, g: 3 });
    // Zero has no -0 artifact
    const zero = exifPentaxWbShiftToColorful(0, 0);
    expect(Object.is(zero.a, 0)).toBe(true);
    expect(Object.is(zero.g, 0)).toBe(true);

    // Exact inverse round-trip
    for (const [a, g] of [
      [-14, 14],
      [6, -2],
      [0, 0],
      [-3, -5],
    ] as const) {
      const exif = colorfulWbShiftToExifPentax(a, g);
      expect(exifPentaxWbShiftToColorful(exif.wbShiftAb, exif.wbShiftGm)).toEqual({ a, g });
    }

    // Parses ExifTool JSON tag records
    expect(parseExifPentaxWbShift({ WBShiftAB: '-4', WBShiftGM: 2 })).toEqual({ a: 4, g: -2 });
    expect(parseExifPentaxWbShift({})).toBeNull();
  });

  it('parses and formats Fujifilm WhiteBalanceFineTune in both x20 raw and menu-step scales', () => {
    expect(parseExifFujiWbFineTune('Red +40, Blue -60')).toEqual({
      r: 2,
      b: -3,
      rawR: 40,
      rawB: -60,
      divisor: 20,
    });
    expect(parseExifFujiWbFineTune('Red +2, Blue -3')).toEqual({
      r: 2,
      b: -3,
      rawR: 2,
      rawB: -3,
      divisor: 1,
    });
    expect(parseExifFujiWbFineTune('40 -80')).toEqual({
      r: 2,
      b: -4,
      rawR: 40,
      rawB: -80,
      divisor: 20,
    });
    expect(parseExifFujiWbFineTune([20, 0])).toEqual({
      r: 1,
      b: 0,
      rawR: 20,
      rawB: 0,
      divisor: 20,
    });
    expect(parseExifFujiWbFineTune('R+3 B-5', 'steps')).toEqual({
      r: 3,
      b: -5,
      rawR: 3,
      rawB: -5,
      divisor: 1,
    });
    expect(parseExifFujiWbFineTune('not valid')).toBeNull();

    expect(formatExifFujiWbFineTune(2, -3)).toBe('Red +40, Blue -60');
    expect(formatExifFujiWbFineTune(2, -3, 1)).toBe('Red +2, Blue -3');
  });
});
