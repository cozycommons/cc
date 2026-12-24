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

function makeFakeDoc() {
  const listeners = new Map();
  const doc = {
    pointerLockElement: null,
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    emit(name, event) {
      for (const fn of Array.from(listeners.get(name) || [])) fn(event);
    },
    exitPointerLock: vi.fn(() => {
      doc.pointerLockElement = null;
      doc.emit('pointerlockchange');
    }),
  };
  return doc;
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
  const air = computeCanvasSize({ cssWidth: 1440, cssHeight: 900, dpr: 2, tier: 'performance' });
  expect(air.height).toBeLessThanOrEqual(720);
  expect(air.width % 2).toBe(0);
  expect(air.height % 2).toBe(0);
  expect(air.upscaled).toBe(true);
  expect(air.sharpen).toBe(true);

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

  expect(createQuality({ game: 'mw2', sent: 'high', storage: shared }).get()).toBe('balanced');
  expect(createQuality({ game: 'mw2', sent: 'performance', storage: shared }).get()).toBe('performance');
  expect(readQuality('bogus')).toBeNull();
  expect(CAS_WGSL).toContain('CasParams');
});

it('falls back when unadjustedMovement fails, waits on non-promise locks, and never suppresses clicks after refusal', async () => {
  const doc = makeFakeDoc();
  const canvas = {
    requestPointerLock: vi.fn((opts) => {
      if (opts?.unadjustedMovement) return Promise.reject(new Error('not supported'));
      doc.pointerLockElement = canvas;
      doc.emit('pointerlockchange');
      return Promise.resolve();
    }),
  };

  const pl = createPointerLock(canvas, { doc, now: () => 1000, suppressClickMs: 150 });
  expect(await pl.request()).toBe(true);
  expect(pl.lastOptions).toEqual({});
  expect(pl.shouldSuppressClick()).toBe(true);
  expect(pl.shouldSuppressClick()).toBe(false);
  pl.release();

  // Non-promise requestPointerLock (older browsers): wait for pointerlockchange asynchronously.
  const legacyCanvas = {
    requestPointerLock: vi.fn(() => {
      setTimeout(() => {
        doc.pointerLockElement = legacyCanvas;
        doc.emit('pointerlockchange');
      }, 5);
      return undefined;
    }),
  };
  const plLegacy = createPointerLock(legacyCanvas, { doc, now: () => 1000, eventWaitMs: 200 });
  expect(await plLegacy.request()).toBe(true);
  expect(plLegacy.shouldSuppressClick()).toBe(true);
  plLegacy.release();

  // Refused lock must not eat clicks.
  const refusedCanvas = { requestPointerLock: vi.fn(() => Promise.reject(new Error('refused'))) };
  const pl2 = createPointerLock(refusedCanvas, { doc, now: () => 1000 });
  expect(await pl2.request()).toBe(false);
  expect(pl2.shouldSuppressClick()).toBe(false);
  pl.destroy();
  plLegacy.destroy();
  pl2.destroy();
});

it('implements the full window.__cozyPerf contract with null for unmeasured metrics', () => {
  const perf = createCozyPerf('mw2', { source: 'engine' });
  expect(globalThis.__cozyPerf).toBe(perf);

  const empty = perf.snapshot();
  expect(empty.coldBytes).toBeNull();
  expect(empty.fetchedPaks).toBeNull();
  expect(empty.wasmFetchMs).toBeNull();
  expect(empty.windowMs).toBeNull();
  expect(empty.p95Ms).toBeNull();
  expect(empty.p99Ms).toBeNull();
  expect(empty.onePctLowFps).toBeNull();
  expect(empty.pointOnePctLowFps).toBeNull();
  expect(empty.hitchesOver16).toBeNull();
  expect(empty.hitchesOver33).toBeNull();
  expect(empty.hitchesOver50).toBeNull();
  expect(empty.freezesOver100).toBeNull();

  perf.mark('bootMs', 120.4);
  perf.mark('wasmFetchMs', 42.1);
  perf.mark('playableMs', 950.2);
  expect(perf.ready).toBe(true);

  for (let i = 0; i < 20; i += 1) perf.recordFrame(10);
  expect(perf.snapshot().p95Ms).toBe(10);
  expect(perf.snapshot().p99Ms).toBeNull();

  for (let i = 0; i < 79; i += 1) perf.recordFrame(10);
  perf.recordFrame(120);
  const snap = perf.snapshot();
  expect(snap.windowFrames).toBe(100);
  expect(snap.windowMs).toBe(1110);
  expect(snap.p50Ms).toBe(10);
  expect(snap.p95Ms).toBe(10);
  expect(snap.p99Ms).toBe(120);
  expect(snap.onePctLowFps).toBe(8.3);
  expect(snap.pointOnePctLowFps).toBeNull();
  expect(snap.hitchesOver16).toBe(1);
  expect(snap.hitchesOver33).toBe(1);
  expect(snap.hitchesOver50).toBe(1);
  expect(snap.freezesOver100).toBe(1);

  for (let i = 0; i < 900; i += 1) perf.recordFrame(10);
  expect(perf.snapshot().pointOnePctLowFps).toBe(8.3);

  expect(perf.resetWindow()).toBe(true);
  expect(perf.snapshot().windowFrames).toBe(0);
  expect(perf.snapshot().hitchesOver16).toBeNull();
  expect(perf.frames).toBe(1000);

  // Circular ring buffer overwrites oldest samples in O(1) once capacity is reached.
  const small = createCozyPerf('mw2', { maxSamples: 100, install: false });
  small.recordFrame(150);
  for (let i = 0; i < 100; i += 1) small.recordFrame(8);
  expect(small.frames).toBe(101);
  expect(small.snapshot().windowFrames).toBe(100);
  expect(small.snapshot().maxMs).toBe(8);
  expect(small.snapshot().freezesOver100).toBe(0);
});
