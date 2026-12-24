import { afterEach, expect, it, vi } from 'vitest';
import {
  CAS_WGSL,
  computeCanvasSize,
  createQuality,
  detectGpuTier,
  readQuality,
} from '../../../backend/arcade/game_web/cozy-quality.mjs';
import { createPointerLock } from '../../../backend/arcade/game_web/cozy-pointer-lock.mjs';
import { createCozyPerf } from '../../../backend/arcade/game_web/cozy-perf.mjs';

function storage() {
  const items = new Map();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  delete globalThis.__cozyPerf;
});

it('detects laptop/Retina/iGPU as performance and RTX 4090 as high (4K capable)', () => {
  expect(detectGpuTier({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ renderer: 'Apple M3 Max', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ renderer: 'NVIDIA GeForce RTX 2070 SUPER', dpr: 1 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'Apple M2', dpr: 2 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'Intel(R) Iris(R) Xe Graphics', dpr: 1 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'NVIDIA GeForce RTX 4090', mobile: true, dpr: 3 })).toBe('performance');
});

it('computes downscaled sharpened sizes on Retina laptops and full 4K on RTX 4090 TVs', () => {
  // MacBook Air 2x Retina (1440x900 CSS -> 2880x1800 native) in performance tier
  const air = computeCanvasSize({ cssWidth: 1440, cssHeight: 900, dpr: 2, tier: 'performance' });
  expect(air.height).toBeLessThanOrEqual(720);
  expect(air.width % 2).toBe(0);
  expect(air.height % 2).toBe(0);
  expect(air.upscaled).toBe(true);
  expect(air.sharpen).toBe(true);

  // 4K TV at 150% Windows scaling (2560x1440 CSS, dpr 1.5 -> 3840x2160 native) in high tier
  const tv4k = computeCanvasSize({ cssWidth: 2560, cssHeight: 1440, dpr: 1.5, tier: 'high' });
  expect(tv4k.width).toBe(3840);
  expect(tv4k.height).toBe(2160);
  expect(tv4k.upscaled).toBe(false);
  expect(tv4k.sharpen).toBe(false);
});

it('persists quality overrides until the lobby sends a different tier', () => {
  const shared = storage();
  const q1 = createQuality({ game: 'mw2', sent: null, renderer: 'RTX 4090', storage: shared });
  expect(q1.get()).toBe('auto');
  expect(q1.resolved().id).toBe('high');
  expect(q1.set('performance')).toBe('performance');

  const q2 = createQuality({ game: 'mw2', sent: null, renderer: 'RTX 4090', storage: shared });
  expect(q2.get()).toBe('performance');

  const q3 = createQuality({ game: 'mw2', sent: 'high', renderer: 'RTX 4090', storage: shared });
  expect(q3.get()).toBe('high');
  expect(q3.set('balanced')).toBe('balanced');

  // Same lobby value keeps the in-game change; a new lobby value wins.
  expect(createQuality({ game: 'mw2', sent: 'high', storage: shared }).get()).toBe('balanced');
  expect(createQuality({ game: 'mw2', sent: 'performance', storage: shared }).get()).toBe('performance');
  expect(readQuality('bogus')).toBeNull();
  expect(CAS_WGSL).toContain('CasParams');
});

it('falls back when unadjustedMovement fails and never suppresses clicks after lock refusal', async () => {
  let clock = 1000;
  const listeners = new Map();
  const doc = {
    pointerLockElement: null,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
    exitPointerLock: vi.fn(() => {
      doc.pointerLockElement = null;
      listeners.get('pointerlockchange')?.();
    }),
  };
  const canvas = {
    requestPointerLock: vi.fn((opts) => {
      if (opts?.unadjustedMovement) return Promise.reject(new Error('not supported'));
      doc.pointerLockElement = canvas;
      listeners.get('pointerlockchange')?.();
      return Promise.resolve();
    }),
  };

  const pl = createPointerLock(canvas, { doc, now: () => clock, suppressClickMs: 150 });
  expect(await pl.request()).toBe(true);
  expect(pl.lastOptions).toEqual({});
  expect(pl.shouldSuppressClick()).toBe(true);
  expect(pl.shouldSuppressClick()).toBe(false);

  // Refused lock must not eat clicks
  pl.release();
  canvas.requestPointerLock = vi.fn(() => Promise.reject(new Error('refused')));
  const pl2 = createPointerLock(canvas, { doc, now: () => clock });
  expect(await pl2.request()).toBe(false);
  expect(pl2.shouldSuppressClick()).toBe(false);
  pl.destroy();
  pl2.destroy();
});

it('implements window.__cozyPerf contract accurately without fabricating p99/1% low under 100 samples', () => {
  const perf = createCozyPerf('mw2', { source: 'engine' });
  expect(globalThis.__cozyPerf).toBe(perf);
  perf.mark('bootMs', 120.4);
  perf.mark('playableMs', 950.2);
  expect(perf.ready).toBe(true);

  for (let i = 0; i < 50; i += 1) perf.recordFrame(10);
  expect(perf.snapshot().p99Ms).toBeNull();
  expect(perf.snapshot().onePctLowFps).toBeNull();

  for (let i = 0; i < 50; i += 1) perf.recordFrame(i === 49 ? 50 : 10);
  const snap = perf.snapshot();
  expect(snap.windowFrames).toBe(100);
  expect(snap.avgFps).toBeCloseTo(96.2, 1);
  expect(snap.p50Ms).toBe(10);
  expect(snap.p99Ms).toBe(50);
  expect(snap.onePctLowFps).toBe(20);
  expect(snap.hitchesOver16).toBe(1);

  perf.resetWindow();
  expect(perf.snapshot().windowFrames).toBe(0);
  expect(perf.frames).toBe(100);
});
