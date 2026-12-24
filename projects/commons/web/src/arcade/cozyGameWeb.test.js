import { afterEach, expect, it, vi } from 'vitest';
import {
  CAS_WGSL,
  SGSR1_WGSL,
  computeCanvasSize,
  createDrsController,
  createQuality,
  detectGpuTier,
  observePhysicalSize,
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

it('detects laptop/iGPU as performance, Safari Apple GPU as balanced, and RTX 4090 as high', () => {
  expect(detectGpuTier({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ renderer: 'Apple M3 Max', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ renderer: 'NVIDIA GeForce RTX 2070 SUPER', dpr: 1 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'Apple GPU', dpr: 2 })).toBe('balanced');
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

it('persists quality overrides, exports SGSR v1 and fixed [0,1] CAS shaders, and supports DRS + physical-pixel resize', () => {
  const shared = storage();
  const q1 = createQuality({ game: 'mw2', sent: null, renderer: 'RTX 4090', storage: shared });
  expect(q1.get()).toBe('auto');
  expect(q1.resolved().id).toBe('high');
  expect(q1.set('performance')).toBe('performance');
  expect(createQuality({ game: 'mw2', sent: null, renderer: 'RTX 4090', storage: shared }).get()).toBe('performance');
  expect(createQuality({ game: 'mw2', sent: 'high', renderer: 'RTX 4090', storage: shared }).get()).toBe('high');
  expect(readQuality('bogus')).toBeNull();

  // SGSR v1 (BSD-3-Clause) and fixed 5-tap CAS ([0, 1] range attenuation)
  expect(SGSR1_WGSL).toContain('Qualcomm Innovation Center');
  expect(SGSR1_WGSL).toContain('textureGather(1, srcTex');
  expect(CAS_WGSL).toContain('vec3(1.0) - mx');
  expect(CAS_WGSL).not.toContain('2.0 - mx');

  // Discrete-step DRS: ignores a single 900 ms loading hitch at 60 Hz VSync, drops on sustained slow frames,
  // recovers at steady 16.67 ms VSync frames, and backs off if a step-up probe fails immediately.
  const drs = createDrsController({ targetFps: 60, steps: [0.8, 0.9, 1.0], downFrames: 5, upFrames: 20, probeWindow: 20 });
  for (let i = 0; i < 30; i += 1) drs.sample(16.67);
  expect(drs.scale).toBe(1.0);
  // Single 900 ms hitch must NOT drop scale
  drs.sample(900);
  for (let i = 0; i < 30; i += 1) drs.sample(16.67);
  expect(drs.scale).toBe(1.0);
  // Sustained 25 ms frames drop cleanly one step to 0.9 (fresh window prevents stale double-drop)
  for (let i = 0; i < 14; i += 1) drs.sample(25);
  expect(drs.scale).toBe(0.9);
  // Steady 60 Hz VSync (16.67 ms) recovers back to 1.0
  for (let i = 0; i < 40 && drs.scale < 1.0; i += 1) drs.sample(16.67);
  expect(drs.scale).toBe(1.0);
  // Immediate failure during probeWindow drops back to 0.9 and doubles upFrames backoff
  const beforeBackoff = drs.upFrames;
  for (let i = 0; i < 12; i += 1) drs.sample(25);
  expect(drs.scale).toBe(0.9);
  expect(drs.upFrames).toBe(beforeBackoff * 2);

  // observePhysicalSize uses devicePixelContentBoxSize and falls back cleanly on Safari
  const sizes = [];
  class SafariObserver {
    constructor(cb) { this.cb = cb; }
    observe(_el, opts) {
      if (opts?.box === 'device-pixel-content-box') throw new TypeError('unsupported box');
      this.cb([{ contentRect: { width: 1280, height: 720 } }]);
    }
    disconnect() {}
  }
  const stop = observePhysicalSize({}, (sz) => sizes.push(sz), { win: { devicePixelRatio: 1.5 }, Observer: SafariObserver });
  expect(sizes[0]).toEqual({ width: 1920, height: 1080, dpr: 1.5 });
  stop();
});

it('caches unsupported unadjustedMovement for Safari, tracks Esc cooldown, filters first-frame spike, and locks keyboard', async () => {
  let clock = 1000;
  const doc = makeFakeDoc();
  const err = new Error('unadjustedMovement unsupported');
  err.name = 'NotSupportedError';
  const canvas = {
    requestPointerLock: vi.fn((opts) => {
      if (opts?.unadjustedMovement) return Promise.reject(err);
      doc.pointerLockElement = canvas;
      doc.emit('pointerlockchange');
      return Promise.resolve();
    }),
  };
  const lockFn = vi.fn(() => Promise.resolve());
  const unlockFn = vi.fn();
  const nav = { keyboard: { lock: lockFn, unlock: unlockFn } };

  const pl = createPointerLock(canvas, { doc, nav, now: () => clock, suppressClickMs: 150, escCooldownMs: 1300 });
  expect(await pl.request()).toBe(true);
  expect(pl.unadjustedSupported).toBe(false);
  expect(pl.lastOptions).toEqual({});
  expect(pl.shouldSuppressClick()).toBe(true);
  expect(pl.shouldSuppressClick()).toBe(false);

  // First post-lock spike dropped; subsequent large flick passes through
  expect(pl.filterDelta(600, -400)).toEqual([0, 0]);
  expect(pl.filterDelta(600, -400)).toEqual([600, -400]);

  // Exiting lock starts ~1.3 s Chromium Esc cooldown
  pl.release();
  expect(pl.inCooldown()).toBe(true);
  expect(pl.cooldownRemainingMs()).toBe(1300);
  clock += 1400;
  expect(pl.inCooldown()).toBe(false);

  // Next lock skips unadjustedMovement directly (preserves Safari sync user gesture)
  canvas.requestPointerLock.mockClear();
  expect(await pl.request()).toBe(true);
  expect(canvas.requestPointerLock).toHaveBeenCalledTimes(1);
  expect(canvas.requestPointerLock).toHaveBeenCalledWith();

  expect(await pl.lockKeyboard()).toBe(true);
  expect(lockFn).toHaveBeenCalledWith(['Tab', 'KeyW', 'KeyA', 'KeyS', 'KeyD']);
  pl.destroy();
  expect(unlockFn).toHaveBeenCalled();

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
  const plLegacy = createPointerLock(legacyCanvas, { doc, now: () => clock, eventWaitMs: 200 });
  expect(await plLegacy.request()).toBe(true);
  expect(plLegacy.shouldSuppressClick()).toBe(true);
  plLegacy.release();
  plLegacy.destroy();
});

it('implements the full window.__cozyPerf contract with O(1) ring buffer and null for unmeasured metrics', () => {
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

  const small = createCozyPerf('mw2', { maxSamples: 100, install: false });
  small.recordFrame(150);
  for (let i = 0; i < 100; i += 1) small.recordFrame(8);
  expect(small.frames).toBe(101);
  expect(small.snapshot().windowFrames).toBe(100);
  expect(small.snapshot().maxMs).toBe(8);
  expect(small.snapshot().freezesOver100).toBe(0);
});
