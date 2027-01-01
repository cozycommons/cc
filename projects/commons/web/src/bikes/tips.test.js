// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ridingTips } from './tips.js';

describe('NYC riding tips', () => {
  it('gives one sharp Midtown downtown avenue tip without spurious crosstown noise', () => {
    const tips = ridingTips(
      { lat: 40.74964, lng: -73.98805 }, // 6 Ave & W 34 St
      { lat: 40.73455, lng: -73.99074 }, // Broadway & E 14 St
    );
    expect(tips).toHaveLength(1);
    expect(tips[0]).toMatch(/Broadway, 7th Ave, or 5th Ave/i);
  });

  it('gives eastbound even-street rule for crosstown east rides', () => {
    const tips = ridingTips(
      { lat: 40.7510, lng: -73.9980 }, // 10 Ave & W 30 St
      { lat: 40.7445, lng: -73.9780 }, // 2 Ave & E 33 St
    );
    expect(tips.some((t) => /even-numbered streets run eastbound/i.test(t))).toBe(true);
  });

  it('gives westbound odd-street rule for crosstown west rides', () => {
    const tips = ridingTips(
      { lat: 40.7445, lng: -73.9780 },
      { lat: 40.7510, lng: -73.9980 },
    );
    expect(tips.some((t) => /odd-numbered streets run westbound/i.test(t))).toBe(true);
  });

  it('suggests the closest East River bridge between Manhattan and Brooklyn', () => {
    const tips = ridingTips(
      { lat: 40.7190, lng: -73.9880 }, // LES
      { lat: 40.7120, lng: -73.9570 }, // Williamsburg
    );
    expect(tips[0]).toMatch(/Williamsburg Bridge/i);
  });
});
