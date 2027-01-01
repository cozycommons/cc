import { afterEach, expect, it, vi } from 'vitest';
import { NoColorSpace, PlaneGeometry, RepeatWrapping, SRGBColorSpace } from 'three';
import { surfaceMaps, worldUVs } from '@cozy/apartment-3d/textures.js';
import { ResourcePool } from '@cozy/apartment-3d/resources.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('caches deterministic albedo and packed relief per renderer, then releases both exactly once', () => {
  vi.stubGlobal('CanvasRenderingContext2D', class {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    return {
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: ({ data }) => { this.pixels = data; },
    };
  });
  const a = new ResourcePool(), b = new ResourcePool();
  for (const surface of ['plank', 'tile', 'stone', 'plaster', 'weave', 'rug']) {
    const maps = surfaceMaps(a, surface);
    const other = surfaceMaps(b, surface);
    expect(surfaceMaps(a, surface)).toBe(maps);
    expect(other.map).not.toBe(maps.map);
    expect(maps.map.colorSpace).toBe(SRGBColorSpace);
    expect(maps.bumpMap.colorSpace).toBe(NoColorSpace);
    expect(maps.roughnessMap).toBe(maps.bumpMap);
    for (const key of ['map', 'bumpMap']) {
      const map = maps[key];
      expect(map.wrapS).toBe(RepeatWrapping);
      expect(map.wrapT).toBe(RepeatWrapping);
      const pixels = map.image.pixels;
      expect(pixels.every((value, i) => value === other[key].image.pixels[i])).toBe(true);
      expect(pixels.some((v, i) => i % 4 === 0 && v !== pixels[0])).toBe(true);
      vi.spyOn(map, 'dispose');
    }
  }
  const textures = [...a.counts.keys()];
  a.disposeAll();
  a.disposeAll();
  for (const texture of textures) expect(texture.dispose).toHaveBeenCalledOnce();
  b.disposeAll();
});

it('falls back to untextured materials when a 2D context is unavailable', () => {
  vi.stubGlobal('CanvasRenderingContext2D', class {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  expect(surfaceMaps(new ResourcePool(), 'plank')).toEqual({});
});

it('keeps grain and grout aligned in metres across differently sized adjacent floors', () => {
  for (const [surface, period] of [['tile', 1.2], ['plank', 3.2]]) {
    const a = worldUVs(new PlaneGeometry(2, 1.4), surface);
    const b = worldUVs(new PlaneGeometry(6, 1.4).translate(4, 0, 0), surface);
    expect(a.attributes.uv.getX(1)).toBeCloseTo(b.attributes.uv.getX(0));
    expect(b.attributes.uv.getX(1) - b.attributes.uv.getX(0)).toBeCloseTo(6 / period);
    expect(a.attributes.uv.getY(0) - a.attributes.uv.getY(2)).toBeCloseTo(1.4 / period);
    a.dispose();
    b.dispose();
  }
});
