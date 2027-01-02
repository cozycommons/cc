import { afterEach, expect, it, vi } from 'vitest';
import {
  CAS_WGSL,
  SGSR1_WGSL,
  computeCanvasSize,
  createDrsController,
  createQuality,
  detectGpuTier,
  detectWebGlRenderer,
  observePhysicalSize,
  readQuality,
} from '../../../backend/arcade/game_web/cozy-quality.mjs';
import { createPointerLock } from '../../../backend/arcade/game_web/cozy-pointer-lock.mjs';
import { createCozyPerf } from '../../../backend/arcade/game_web/cozy-perf.mjs';
import { createFrameDrops } from '../../../backend/arcade/game_web/cozy-frame-drops.mjs';
import { browserName, createPerfReports, graphicsCard } from '../../../backend/arcade/game_web/cozy-perf-report.mjs';
import { createPageMonitor, scriptName, startMonitor } from '../../../backend/arcade/game_web/cozy-perf-auto.mjs';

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

it('detects laptop/iGPU as performance, Safari Apple GPU as balanced, and RTX 4090 / desktop architectures accurately', () => {
  expect(detectGpuTier({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ renderer: 'Apple M3 Max', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ renderer: 'NVIDIA GeForce RTX 2070 SUPER', dpr: 1 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'Apple GPU', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'Apple GPU', vendor: 'apple', architecture: 'metal-3', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ vendor: 'apple', architecture: 'metal-3', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ vendor: 'apple', architecture: 'apple', device: 'apple', description: 'apple', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'Apple M2', dpr: 2 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', dpr: 2 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'Apple M2', vendor: 'apple', architecture: 'metal-3', dpr: 2 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'Intel(R) Iris(R) Xe Graphics', dpr: 1 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'AMD Radeon(TM) Graphics', dpr: 2 })).toBe('performance');
  expect(detectGpuTier({ renderer: 'NVIDIA GeForce RTX 4090', mobile: true, dpr: 3 })).toBe('performance');

  // Blank WebGPU adapter.info.description with NVIDIA/AMD architecture fields or vendor-only hints
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'ada-lovelace', description: '', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'lovelace', description: '', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'ada', description: '', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'blackwell', description: '', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'hopper', description: '', dpr: 2 })).toBe('high');
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'ampere', description: '', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ vendor: 'nvidia', architecture: 'turing', description: '', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ vendor: 'amd', architecture: 'rdna-3', description: '', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ vendor: 'amd', architecture: 'navi', description: '', dpr: 2 })).toBe('balanced');

  // Unknown discrete NVIDIA / AMD / Radeon desktop GPUs must NEVER downgrade to performance just because dpr >= 2
  expect(detectGpuTier({ renderer: 'nvidia', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'amd', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'radeon', dpr: 2 })).toBe('balanced');
  expect(detectGpuTier({ renderer: 'NVIDIA GeForce RTX 4060', architecture: 'ada-lovelace', dpr: 2 })).toBe('balanced');
});

it('detectWebGlRenderer prefers UNMASKED_RENDERER_WEBGL and cleans up temporary contexts', () => {
  const loseContext = vi.fn();
  const mockGl = {
    RENDERER: 0x1f01,
    getExtension: vi.fn((name) => {
      if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 0x9246 };
      if (name === 'WEBGL_lose_context') return { loseContext };
      return null;
    }),
    getParameter: vi.fn((param) => (param === 0x9246 ? 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)' : 'WebKit WebGL')),
  };
  const mockDoc = { createElement: () => ({ getContext: () => mockGl }) };
  expect(detectWebGlRenderer({ doc: mockDoc })).toBe('ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)');
  expect(loseContext).toHaveBeenCalledTimes(1);

  // Fallback to masked RENDERER when debug extension is unavailable
  const maskedGl = {
    RENDERER: 0x1f01,
    getExtension: () => null,
    getParameter: (param) => (param === 0x1f01 ? 'Apple GPU' : ''),
  };
  expect(detectWebGlRenderer({ canvas: { getContext: () => maskedGl } })).toBe('Apple GPU');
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
  expect(drs.ceiling).toBe(1.0);

  // Second probe into 1.0 that fails caps ceiling at 0.9 so DRS stops probing upward until reset()
  for (let i = 0; i < 60 && drs.scale < 1.0; i += 1) drs.sample(16.67);
  expect(drs.scale).toBe(1.0);
  for (let i = 0; i < 12; i += 1) drs.sample(25);
  expect(drs.scale).toBe(0.9);
  expect(drs.ceiling).toBe(0.9);
  for (let i = 0; i < 500; i += 1) {
    const res = drs.sample(16.67);
    expect(res.scale).toBe(0.9);
  }
  // reset() clears the learned ceiling cap
  drs.reset(0.9);
  expect(drs.ceiling).toBe(1.0);
  for (let i = 0; i < 40 && drs.scale < 1.0; i += 1) drs.sample(16.67);
  expect(drs.scale).toBe(1.0);

  // observePhysicalSize uses devicePixelContentBoxSize and falls back cleanly on Safari (including DPR changes via matchMedia)
  const sizes = [];
  const dprListeners = [];
  const win = {
    devicePixelRatio: 1.5,
    matchMedia: vi.fn((query) => ({
      media: query,
      addEventListener: (_evt, fn) => { dprListeners.push({ query, fn }); },
      removeEventListener: (_evt, fn) => {
        const at = dprListeners.findIndex((l) => l.fn === fn);
        if (at >= 0) dprListeners.splice(at, 1);
      },
    })),
  };
  const el = { getBoundingClientRect: () => ({ width: 1280, height: 720 }) };
  class SafariObserver {
    constructor(cb) { this.cb = cb; }
    observe(_el, opts) {
      if (opts?.box === 'device-pixel-content-box') throw new TypeError('unsupported box');
      this.cb([{ contentRect: { width: 1280, height: 720 } }]);
    }
    disconnect() {}
  }
  const stop = observePhysicalSize(el, (sz) => sizes.push(sz), { win, Observer: SafariObserver });
  expect(sizes[0]).toEqual({ width: 1920, height: 1080, dpr: 1.5 });
  expect(dprListeners).toHaveLength(1);
  expect(dprListeners[0].query).toBe('(resolution: 1.5dppx), (-webkit-device-pixel-ratio: 1.5)');
  win.devicePixelRatio = 2;
  dprListeners[0].fn();
  expect(sizes[1]).toEqual({ width: 2560, height: 1440, dpr: 2 });
  expect(dprListeners).toHaveLength(1);
  expect(dprListeners[0].query).toBe('(resolution: 2dppx), (-webkit-device-pixel-ratio: 2)');
  stop();
  expect(dprListeners).toHaveLength(0);

  // A resize handler that throws must not end the watch
  let fail = false;
  const stopThrowing = observePhysicalSize(el, () => { if (fail) throw new Error('resize'); }, { win, Observer: SafariObserver });
  fail = true;
  expect(() => dprListeners[0].fn()).toThrow('resize');
  expect(dprListeners).toHaveLength(1);
  stopThrowing();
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

it('deduplicates concurrent pointer lock requests and falls back ONLY on NotSupportedError', async () => {
  const doc = makeFakeDoc();
  let resolveLock;
  const canvas = {
    requestPointerLock: vi.fn(() => new Promise((resolve) => {
      resolveLock = () => {
        doc.pointerLockElement = canvas;
        doc.emit('pointerlockchange');
        resolve();
      };
    })),
  };
  const pl = createPointerLock(canvas, { doc });
  const p1 = pl.request();
  const p2 = pl.request();
  expect(p1).toBe(p2);
  expect(canvas.requestPointerLock).toHaveBeenCalledTimes(1);
  resolveLock();
  expect(await Promise.all([p1, p2])).toEqual([true, true]);
  pl.release();
  pl.destroy();

  // Browser/user refusal (SecurityError) must NOT fall back to plain requestPointerLock()
  const onError = vi.fn();
  const secErr = new Error('User exited lock too recently');
  secErr.name = 'SecurityError';
  const refusedCanvas = {
    requestPointerLock: vi.fn(() => Promise.reject(secErr)),
  };
  const plRefused = createPointerLock(refusedCanvas, { doc, onError });
  expect(await plRefused.request()).toBe(false);
  expect(refusedCanvas.requestPointerLock).toHaveBeenCalledTimes(1);
  expect(plRefused.unadjustedSupported).toBe(true);
  expect(onError).toHaveBeenCalledWith(secErr);
  plRefused.destroy();

  // pointerlockerror event refusal must also NOT retry with plain requestPointerLock()
  const errEventCanvas = {
    requestPointerLock: vi.fn(() => {
      setTimeout(() => doc.emit('pointerlockerror', { type: 'pointerlockerror' }), 1);
      return undefined;
    }),
  };
  const plErrEvent = createPointerLock(errEventCanvas, { doc, eventWaitMs: 200 });
  expect(await plErrEvent.request()).toBe(false);
  expect(errEventCanvas.requestPointerLock).toHaveBeenCalledTimes(1);
  expect(plErrEvent.unadjustedSupported).toBe(true);
  plErrEvent.destroy();
});

it('synchronizes lock state when requestPointerLock resolves before pointerlockchange and avoids pointerlockerror races', async () => {
  let clock = 5000;
  const doc = makeFakeDoc();
  const changes = [];
  // Chrome 159 macOS sets pointerLockElement and resolves the Promise before dispatching pointerlockchange.
  const chromeCanvas = {
    requestPointerLock: vi.fn(() => {
      doc.pointerLockElement = chromeCanvas;
      return Promise.resolve();
    }),
  };
  const plChrome = createPointerLock(chromeCanvas, { doc, now: () => clock, onChange: (l) => changes.push(l) });
  expect(await plChrome.request()).toBe(true);
  expect(plChrome.shouldSuppressClick()).toBe(true);
  expect(plChrome.filterDelta(500, -300)).toEqual([0, 0]);
  expect(changes).toEqual([true]);
  // Late pointerlockchange must not duplicate onChange(true)
  doc.emit('pointerlockchange');
  expect(changes).toEqual([true]);
  plChrome.release();
  expect(changes).toEqual([true, false]);
  plChrome.destroy();

  // WebKit/Chrome race: pointerlockerror fires BEFORE Promise rejects with NotSupportedError -> must STILL fall back cleanly with 0 onError calls.
  const onFallbackError = vi.fn();
  const notSupported = new Error('unadjustedMovement unsupported');
  notSupported.name = 'NotSupportedError';
  const racingCanvas = {
    requestPointerLock: vi.fn((opts) => {
      if (opts?.unadjustedMovement) {
        return new Promise((_, reject) => {
          queueMicrotask(() => {
            doc.emit('pointerlockerror', { type: 'pointerlockerror' });
            reject(notSupported);
          });
        });
      }
      doc.pointerLockElement = racingCanvas;
      return Promise.resolve();
    }),
  };
  const plRace = createPointerLock(racingCanvas, { doc, now: () => clock, onError: onFallbackError });
  expect(await plRace.request()).toBe(true);
  expect(plRace.unadjustedSupported).toBe(false);
  expect(onFallbackError).not.toHaveBeenCalled();
  plRace.release();
  plRace.destroy();

  // Real rejection + trailing pointerlockerror event must fire onError only ONCE.
  const onRefusedError = vi.fn();
  const wrongDoc = new Error('Pointer lock requires the window to have focus.');
  wrongDoc.name = 'WrongDocumentError';
  const doubleErrCanvas = {
    requestPointerLock: vi.fn(() => {
      setTimeout(() => doc.emit('pointerlockerror', { type: 'pointerlockerror' }), 5);
      return Promise.reject(wrongDoc);
    }),
  };
  const plDouble = createPointerLock(doubleErrCanvas, { doc, now: () => clock, onError: onRefusedError });
  expect(await plDouble.request()).toBe(false);
  await new Promise((r) => setTimeout(r, 15));
  expect(onRefusedError).toHaveBeenCalledTimes(1);
  expect(onRefusedError).toHaveBeenCalledWith(wrongDoc);
  plDouble.destroy();
});

it('keeps reporting refusals when the browser fires lock events inside the call', async () => {
  const doc = makeFakeDoc();
  const onError = vi.fn();
  const canvas = {
    requestPointerLock: vi.fn(() => {
      doc.pointerLockElement = canvas;
      doc.emit('pointerlockchange');
      return Promise.resolve();
    }),
  };
  const pl = createPointerLock(canvas, { doc, onError });
  expect(await pl.request()).toBe(true);
  pl.release();
  doc.emit('pointerlockerror', { type: 'pointerlockerror' });
  expect(onError).toHaveBeenCalledTimes(1);
  pl.destroy();
});

it('keeps the click after locking suppressed when the failed first try reports late', async () => {
  const doc = makeFakeDoc();
  const onError = vi.fn();
  const notSupported = Object.assign(new Error('unsupported'), { name: 'NotSupportedError' });
  const canvas = {
    requestPointerLock: vi.fn((opts) => {
      if (opts?.unadjustedMovement) return Promise.reject(notSupported);
      doc.pointerLockElement = canvas;
      doc.emit('pointerlockchange');
      return Promise.resolve();
    }),
  };
  const pl = createPointerLock(canvas, { doc, now: () => 1000, onError });
  expect(await pl.request()).toBe(true);
  doc.emit('pointerlockerror', { type: 'pointerlockerror' });
  expect(onError).not.toHaveBeenCalled();
  expect(pl.shouldSuppressClick()).toBe(true);
  pl.destroy();
});

it('still falls back when another element changes the lock while the first try is pending', async () => {
  const doc = makeFakeDoc();
  const notSupported = Object.assign(new Error('unsupported'), { name: 'NotSupportedError' });
  let rejectFirst;
  const canvas = {
    requestPointerLock: vi.fn((opts) => {
      if (opts?.unadjustedMovement) return new Promise((_, reject) => { rejectFirst = reject; });
      doc.pointerLockElement = canvas;
      return Promise.resolve();
    }),
  };
  const pl = createPointerLock(canvas, { doc });
  const request = pl.request();
  doc.emit('pointerlockchange');
  rejectFirst(notSupported);
  expect(await request).toBe(true);
  expect(pl.unadjustedSupported).toBe(false);
  pl.destroy();
});

it('calls nothing after destroy, even when a request settles later', async () => {
  const doc = makeFakeDoc();
  const onChange = vi.fn();
  const onError = vi.fn();
  let settle;
  const canvas = { requestPointerLock: vi.fn(() => new Promise((resolve, reject) => { settle = { resolve, reject }; })) };
  const granted = createPointerLock(canvas, { doc, onChange, onError });
  const first = granted.request();
  granted.destroy();
  doc.pointerLockElement = canvas;
  settle.resolve();
  expect(await first).toBe(true);
  doc.pointerLockElement = null;
  const refused = createPointerLock(canvas, { doc, onChange, onError });
  const second = refused.request();
  refused.destroy();
  settle.reject(new Error('refused'));
  expect(await second).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it('implements the full window.__cozyPerf contract with O(1) ring buffer, work metrics, and frames reset', () => {
  const perf = createCozyPerf('mw2', { source: 'engine', map: 'mp_dome', engine: 'iw4l' });
  expect(globalThis.__cozyPerf).toBe(perf);

  const empty = perf.snapshot();
  expect(empty.map).toBe('mp_dome');
  expect(empty.engine).toBe('iw4l');
  expect(empty.coldBytes).toBeNull();
  expect(empty.fetchedPaks).toBeNull();
  expect(empty.wasmFetchMs).toBeNull();
  expect(empty.windowMs).toBeNull();
  expect(empty.avgMs).toBeNull();
  expect(empty.onePctLowMs).toBeNull();
  expect(empty.workP50Ms).toBeNull();
  expect(empty.workP99Ms).toBeNull();
  expect(empty.p95Ms).toBeNull();
  expect(empty.p99Ms).toBeNull();
  expect(empty.onePctLowFps).toBeNull();
  expect(empty.pointOnePctLowFps).toBeNull();
  expect(empty.hitchesOver16).toBeNull();
  expect(empty.hitchesOver33).toBeNull();
  expect(empty.hitchesOver50).toBeNull();
  expect(empty.freezesOver100).toBeNull();

  perf.map = 'mp_rust';
  perf.engine = 'opence';
  expect(perf.map).toBe('mp_rust');
  expect(perf.engine).toBe('opence');

  perf.mark('bootMs', 120.4);
  perf.mark('wasmFetchMs', 42.1);
  perf.mark('playableMs', 950.2);
  expect(perf.ready).toBe(true);

  for (let i = 0; i < 20; i += 1) perf.recordFrame(10);
  expect(perf.snapshot().p95Ms).toBe(10);
  expect(perf.snapshot().p99Ms).toBeNull();

  for (let i = 0; i < 79; i += 1) perf.recordFrame(10);
  perf.recordFrame(120);
  for (let i = 0; i < 99; i += 1) perf.recordWork(3.5);
  perf.recordWork(14.2);
  const snap = perf.snapshot();
  expect(snap.windowFrames).toBe(100);
  expect(snap.windowMs).toBe(1110);
  expect(snap.avgMs).toBe(11.1);
  expect(snap.p50Ms).toBe(10);
  expect(snap.p95Ms).toBe(10);
  expect(snap.p99Ms).toBe(120);
  expect(snap.onePctLowMs).toBe(120);
  expect(snap.onePctLowFps).toBe(8.3);
  expect(snap.pointOnePctLowFps).toBeNull();
  expect(snap.workP50Ms).toBe(3.5);
  expect(snap.workP99Ms).toBe(14.2);
  expect(snap.hitchesOver16).toBe(1);
  expect(snap.hitchesOver33).toBe(1);
  expect(snap.hitchesOver50).toBe(1);
  expect(snap.freezesOver100).toBe(1);

  for (let i = 0; i < 900; i += 1) perf.recordFrame(10);
  expect(perf.snapshot().pointOnePctLowFps).toBe(8.3);

  expect(perf.resetWindow()).toBe(true);
  expect(perf.snapshot().windowFrames).toBe(0);
  expect(perf.snapshot().avgMs).toBeNull();
  expect(perf.snapshot().onePctLowMs).toBeNull();
  expect(perf.snapshot().workP50Ms).toBeNull();
  expect(perf.snapshot().workP99Ms).toBeNull();
  expect(perf.snapshot().hitchesOver16).toBeNull();
  expect(perf.frames).toBe(0);

  const small = createCozyPerf('mw2', { maxSamples: 100, install: false });
  small.recordFrame(150);
  for (let i = 0; i < 100; i += 1) small.recordFrame(8);
  expect(small.frames).toBe(101);
  expect(small.snapshot().windowFrames).toBe(100);
  expect(small.snapshot().maxMs).toBe(8);
  expect(small.snapshot().freezesOver100).toBe(0);
});

function drops(judge = () => 'unknown') {
  const recorder = createFrameDrops({ columns: ['work', 'load'], judge });
  const frame = (ms, work = 2, load = 1) => {
    const at = recorder.next();
    recorder.row[at + 1] = work;
    recorder.row[at + 2] = load;
    recorder.commit(ms);
  };
  return { ...recorder, frame, steady: (n, ms = 10) => { for (let i = 0; i < n; i += 1) frame(ms); } };
}

it('keeps the frames around a slow one, with its cause and what was lost to it', () => {
  const seen = [];
  const { frame, steady, moments, causes, summary } = drops((row, at, typical, medianMs) => {
    seen.push([row[at + 1], typical[1] > 0 && typical[1] <= 2, row[row.back(at, 1) + 1], medianMs]);
    return row[at + 1] > 20 ? 'work' : 'unknown';
  });
  steady(200);
  frame(40, 35, 9);
  steady(50);
  frame(21, 3);
  steady(9);
  frame(24, 30);
  steady(50);
  expect(seen).toEqual([[35, true, 2, 10], [3, true, 2, 10], [30, true, 2, 10]]);
  const [worst, second, ...rest] = moments();
  expect(rest).toEqual([]);
  expect(worst).toMatchObject({ ms: 40, medianMs: 10, cause: 'work', slowFrame: 30, atSeconds: 2 });
  expect(worst.frames).toHaveLength(41);
  expect(worst.frames[30]).toEqual([40, 35, 9]);
  expect(worst.frames[31]).toEqual([10, 2, 1]);
  expect(second).toMatchObject({ ms: 24, cause: 'work' });
  expect(second.frames[second.slowFrame - 10]).toEqual([21, 3, 1]);
  expect(causes()).toEqual([
    { cause: 'work', frames: 2, lostMs: 44, startLostMs: 44 }, { cause: 'unknown', frames: 1, lostMs: 11, startLostMs: 11 },
  ]);
  expect(summary()).toEqual({
    frames: 312, seconds: 3.2, avgFps: 98.3, onePctLowFps: 35.3, worstMs: 40, over33: 1, over50: 0, over100: 0, slowFrames: 3, steadySlowSeconds: 0, throttledSeconds: 0,
  });
});

it('keeps the worst twenty of a whole match, not the first, and starts again when asked', () => {
  const { frame, steady, moments, summary, reset, causes } = drops();
  steady(100);
  for (let i = 0; i < 60; i += 1) {
    frame(30 + i);
    steady(40);
  }
  expect(moments().map(({ ms }) => ms)).toEqual(Array.from({ length: 20 }, (_, i) => 89 - i));
  expect(moments(3)).toHaveLength(3);
  expect(summary().slowFrames).toBe(60);
  reset();
  expect(moments()).toEqual([]);
  expect(causes()).toEqual([]);
  expect(summary()).toMatchObject({ frames: 0, avgFps: null, onePctLowFps: null, worstMs: null });
  steady(99);
  expect(summary().onePctLowFps).toBeNull();
});

it('learns what is usual on a PC that is always slow, and counts only the frames that stand out there', () => {
  const seen = [];
  const { frame, summary, causes, moments } = drops((row, at, typical, medianMs, settled) => {
    seen.push([typical[1], medianMs, settled]);
    return row[at + 1] - typical[1] >= (row[at] - medianMs) / 2 ? 'work' : 'unknown';
  });
  for (let i = 0; i < 1000; i += 1) frame(30, 25);
  seen.length = 0;
  frame(90, 25);
  for (let i = 0; i < 20; i += 1) frame(30, 25);
  expect(seen).toEqual([[25, 30, true]]);
  expect(causes()).toEqual([{ cause: 'unknown', frames: 1, lostMs: 60, startLostMs: 0 }]);
  expect(moments()[0]).toMatchObject({ ms: 90, cause: 'unknown' });
  expect(summary()).toMatchObject({ slowFrames: 1, steadySlowSeconds: 30.7, over33: 1, avgFps: 33.3 });
});

it('judges the first frames once there is a median, each with only the frames before it', () => {
  const before = [];
  const { frame, steady, moments, causes, reset } = drops((row, at) => { before.push([row[at], row.back(at, 1), row.back(at, 2)]); return 'load'; });
  steady(300);
  reset();
  frame(120);
  frame(80);
  steady(13);
  expect(causes()).toEqual([]);
  frame(10);
  expect(before).toEqual([[120, -1, -1], [80, 0, -1]]);
  expect(causes()).toEqual([{ cause: 'load', frames: 2, lostMs: 180, startLostMs: 180 }]);
  expect(moments()).toHaveLength(1);
  expect(moments()[0]).toMatchObject({ ms: 120, slowFrame: 0, medianMs: 10, atSeconds: 0.1 });
});

it('tells the judge when it has seen too few frames to compare with', () => {
  const settled = [];
  const { frame, steady } = drops((...args) => { settled.push(args[4]); return 'unknown'; });
  steady(10);
  frame(60);
  steady(25);
  frame(60);
  expect(settled).toEqual([false, true]);
});

it('says null, never 0, for what was not measured, and counts a match longer than any buffer', () => {
  const { frame, steady, moments, summary, causes } = drops();
  steady(20000);
  frame(1500, NaN, 0);
  steady(2);
  const [moment] = moments();
  expect(moment.frames[moment.slowFrame]).toEqual([1500, null, 0]);
  expect(moment.frames).toHaveLength(33);
  expect(summary()).toMatchObject({ frames: 20003, worstMs: 1500, over100: 1, onePctLowFps: 57.3 });
  expect(causes()).toEqual([{ cause: 'unknown', frames: 1, lostMs: 1490, startLostMs: 0 }]);
});

it('leaves out the frames of a covered game, which Chrome draws once a second', () => {
  const { frame, steady, summary, causes, moments } = drops();
  steady(4000, 7);
  frame(684, 0.2);
  for (let i = 0; i < 15; i += 1) frame(i % 2 ? 1007 : 1016, 0.2);
  frame(215, 0.2);
  steady(5, 7);
  frame(1000, 0.2);
  steady(195, 7);
  expect(causes()).toEqual([]);
  expect(moments()).toEqual([]);
  expect(summary()).toMatchObject({ frames: 4200, seconds: 29.4, worstMs: 7, onePctLowFps: 142.9, over100: 0, throttledSeconds: 17.1 });
  steady(100, 7);
  frame(1000);
  steady(40, 7);
  expect(summary()).toMatchObject({ worstMs: 1000, throttledSeconds: 17.1 });
});

it.each([
  ['one freeze of a second', [1007]],
  ['two freezes of a second with play between them', [1007, 7, 1007]],
  ['a second and then a shorter one', [1007, 400]],
  ['a run of other lengths', [300, 1500, 700, 2000, 450, 900]],
  ['a freeze the match ends on', [1000], 0],
])('still counts %s', (_, lengths, after = 100) => {
  const { frame, steady, summary, moments } = drops();
  steady(4000, 7);
  lengths.forEach((ms) => frame(ms, ms / 2));
  steady(after, 7);
  const long = lengths.filter((ms) => ms > 100);
  expect(summary()).toMatchObject({ frames: 4000 + lengths.length + after, over100: long.length, worstMs: Math.max(...lengths), throttledSeconds: 0 });
  const [moment] = moments();
  expect(moment.frames[moment.slowFrame].slice(0, 2)).toEqual([moment.ms, moment.ms / 2]);
});

function reports(replies = []) {
  const sent = [];
  const request = async (url, options) => {
    sent.push({ url, ...options, body: JSON.parse(options.body) });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return { ok: reply ?? true };
  };
  return { sent, reports: createPerfReports({ game: 'mw2', token: 'wp.x', url: 'https://play.test/w/t/performance', request }) };
}

it('sends a match one trimmed performance report, and a later one in its place', async () => {
  const { sent, reports: perf } = reports();
  const frames = Array.from({ length: 41 }, (_, i) => [i, null]);
  const moments = Array.from({ length: 20 }, (_, i) => ({ ms: 90 - i, cause: 'unknown', slowFrame: i ? 30 : 0, frames }));
  expect(await perf.send({ summary: { frames: 10 }, moments, errors: ['a', 'b', 'c', 'd', 'e', 'f'.repeat(900)] }, 'closed')).toBe(true);
  expect(await perf.send({ summary: { frames: 10 }, moments, errors: ['a', 'b', 'c', 'd', 'e', 'f'.repeat(900)] }, 'closed')).toBe(false);
  expect(await perf.send({ summary: { frames: 20 } })).toBe(true);
  perf.next();
  expect(await perf.send({ summary: { frames: 20 } })).toBe(true);
  const [first, second, third] = sent;
  expect(first).toMatchObject({ method: 'PUT', keepalive: true, headers: { 'x-profile-token': 'wp.x' } });
  expect(first.signal).toBeUndefined();
  expect(second.keepalive).toBe(true);
  expect(second.signal).toBeInstanceOf(AbortSignal);
  expect(first.body).toMatchObject({ game: 'mw2', ended: 'closed' });
  expect(first.body.moments.map(({ slowFrame, frames: kept }) => [slowFrame, kept.map(([at]) => at)]))
    .toEqual([[0, [0, 1]], ...Array(4).fill([2, [28, 29, 30, 31]])]);
  expect(first.body.errors.map((text) => text.length)).toEqual([1, 1, 1, 1, 300]);
  expect(second.url).toBe(first.url);
  expect(third.url).not.toBe(first.url);
});

it.each([[true, 0], [false, 1], [undefined, 1]])('with navigator.webdriver %s, sends %i performance reports', async (webdriver, times) => {
  vi.stubGlobal('navigator', { userAgent: '', webdriver });
  try {
    const { sent, reports: perf } = reports();
    expect(await perf.send({ summary: { frames: 10 } }, 'closed')).toBe(times === 1);
    expect(sent).toHaveLength(times);
    const watched = monitored();
    watched.check?.();
    watched.play(30);
    watched.page.dispatchEvent(new Event('pagehide'));
    expect(watched.sent).toHaveLength(times);
    watched.stop?.();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('names the graphics card in letters the server takes', () => {
  expect(graphicsCard(() => '')).toBe(undefined); // Asked again next time.
  expect(graphicsCard(() => 'ANGLE (NVIDIA, NVIDIA GeForce RTX™ 4090 Direct3D11)')).toBe('ANGLE (NVIDIA, NVIDIA GeForce RTX  4090 Direct3D11)');
});

it('never lets a performance report fail loudly or grow large', async () => {
  const { sent, reports: perf } = reports([new Error('offline'), false]);
  expect(await perf.send({ summary: { frames: 1 } })).toBe(false);
  expect(await perf.send({ summary: { frames: 2 } })).toBe(false);
  const wide = [{ ms: 1, slowFrame: 0, frames: [Array(2000).fill(1.25)] }];
  expect(await perf.send({ summary: { frames: 3 }, moments: [...wide, ...wide, ...wide] })).toBe(true);
  expect(sent[2].body.moments).toHaveLength(1);
  expect(await perf.send({ notes: 'x'.repeat(20000) })).toBe(false);
  expect(sent).toHaveLength(3);
  expect(await createPerfReports({ game: 'mw2', request: () => { throw new Error('sent'); } }).send({})).toBe(false);
});

it.each([
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36', 'Chrome 159'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0', 'Edge 159'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/20.1 Safari/605.1.15', 'Safari 20'],
  ['Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0', 'Firefox 150'],
  ['curl/8', undefined],
])('names the browser and nothing else of %s', (agent, name) => {
  expect(browserName(agent)).toBe(name);
});

// A minute of a page at 60 Hz, then one frame of `ms` with what the page and the browser say about it.
function pageWith(ms, { work = 3, late = 0.1, note } = {}) {
  let clock = 0;
  const monitor = createPageMonitor({ now: () => clock });
  const run = (length, pageWork = 3, lateBy = 0.1) => { clock += length; monitor.frame(length, clock, pageWork, lateBy); };
  for (let i = 0; i < 3600; i += 1) run(16.7);
  const start = clock;
  if (note?.before) note.before(monitor);
  run(ms, work, late);
  if (note?.after) { for (let i = 0; i < 5; i += 1) run(16.7); note.after(monitor, start); }
  monitor.finish();
  return monitor;
}

it.each([
  ['page_work', { work: 95 }],
  ['page_work', { late: 90 }],
  ['outside_page', {}],
  ['unknown', { work: NaN, late: NaN }],
  ['window_change', { work: 95, note: { before: (monitor) => monitor.changed() } }],
  ['loading', { note: { after: (monitor, start) => monitor.loaded(start + 50) } }],
  ['layout', { note: { after: (monitor, start) => monitor.long({ startTime: start, duration: 100, styleAndLayoutStart: start + 10 }) } }],
  ['script', { note: { after: (monitor, start) => monitor.long({ startTime: start, duration: 100, scripts: [{ duration: 80, sourceURL: 'https://play.test/arcade/w/wl.secret/app.js?v=1', sourceFunctionName: 'draw' }] }) } }],
])('any page can say that a frame was slow because of %s', (cause, options) => {
  const { drops, scripts } = pageWith(100, options);
  expect(drops.causes()).toEqual([expect.objectContaining({ cause, frames: 1 })]);
  if (cause === 'script') expect(scripts()).toEqual([{ name: 'app.js:draw', ms: 80, count: 1 }]);
});

it('never puts a page address, which holds the launch ticket, in a script name', () => {
  expect(scriptName({ sourceURL: 'https://play.test/arcade/w/wl.secret/', invoker: 'https://play.test/arcade/w/wl.secret/#profile=wp.x' })).toBe('inline');
  expect(scriptName({ sourceURL: '', invoker: 'BUTTON#start.onclick' })).toBe('BUTTON');
});

function monitored(perf, { cozyLoad } = {}) {
  const frames = [];
  const sent = [];
  let id = 0;
  const page = Object.assign(new EventTarget(), {
    document: Object.assign(new EventTarget(), { hidden: false }), innerWidth: 800, innerHeight: 600, devicePixelRatio: 2,
    ...(cozyLoad !== undefined ? { cozyLoad } : {}),
    requestAnimationFrame: (tick) => frames.push(tick), cancelAnimationFrame: () => { frames.length = 0; },
    setInterval: () => 1, clearInterval: vi.fn(),
    requestIdleCallback: (call) => { page.idle = call; return 7; }, cancelIdleCallback: vi.fn(),
  });
  const readCard = vi.fn(() => 'RTX 4090');
  if (perf) globalThis.__cozyPerf = perf;
  const reports = { send: async (report, ended) => { sent.push({ id, ended, ...report }); }, next: () => { id += 1; } };
  const started = startMonitor({ game: 'kids', token: 'wp.x', page, reports, readCard });
  let at = 1000;
  const play = (seconds, frameMs = 20) => {
    const count = Math.round((seconds * 1000) / frameMs);
    for (let i = 0; i < count; i += 1) { at += frameMs; frames.shift()?.(at); }
  };
  return { page, sent, play, frames, readCard, ...started };
}

afterEach(() => { delete globalThis.__cozyPerf; });

it('reports a page that knows nothing about it, once it is hidden and only when there is more to say', () => {
  const { page, sent, play, check, stop } = monitored();
  check();
  play(5);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toEqual([]);
  play(30);
  page.dispatchEvent(new Event('pagehide'));
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toEqual([expect.objectContaining({ ended: 'closed', summary: expect.objectContaining({ avgFps: 50 }), screen: { width: 1600, height: 1200, refreshHz: 50 } })]);
  stop();
});

it('starts another report when the game changes map, and waits for the game to be ready', () => {
  const perf = { ready: false, map: 'mp_dome', source: 'page', snapshot: () => ({ bootMs: 210 }) };
  const { page, sent, play, check, stop } = monitored(perf);
  check();
  play(30);
  perf.ready = true;
  check();
  play(20);
  perf.map = 'mp_nuked';
  check();
  play(20);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent.map(({ id, map, ended, summary }) => [id, map, ended, summary.seconds])).toEqual([[0, 'mp_dome', 'match', 20], [1, 'mp_nuked', 'closed', 20]]);
  expect(sent[0].load).toEqual({ bootMs: 210 });
  stop();
});

it('adds what an engine counted itself, and finds its map where Battlefront keeps it', () => {
  const perf = { ready: true, meta: { map: 'tat1' }, snapshot: () => ({ source: 'engine', avgFps: 30, onePctLowFps: 21, p99Ms: 47, maxMs: 80 }) };
  const { page, sent, play, check, stop } = monitored(perf);
  check();
  play(20);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent[0]).toMatchObject({ map: 'tat1', summary: { avgFps: 50, engineAvgFps: 30, engineOnePctLowFps: 21, engineP99Ms: 47, engineMaxMs: 80 } });
  stop();
});

it('reads the graphics card while the game loads, and not for a game that reports its own frames', () => {
  const { page, sent, play, check, readCard, stop } = monitored();
  expect(readCard).not.toHaveBeenCalled();
  page.idle();
  expect(readCard).toHaveBeenCalledTimes(1);
  check();
  play(20);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent[0].gpu).toBe('RTX 4090');
  stop();
  expect(page.cancelIdleCallback).toHaveBeenCalledWith(7);

  const playing = monitored();
  playing.check();
  playing.page.idle();
  expect(playing.readCard).not.toHaveBeenCalled();
  playing.stop();

  const other = monitored({ ready: false, frameDrops: () => ({}) });
  other.page.idle();
  expect(other.readCard).not.toHaveBeenCalled();
  other.stop();
});

it('leaves a game that reports its own frames alone, and a player who is signed out', () => {
  const { page, sent, play, check, frames } = monitored({ ready: true, frameDrops: () => ({}) });
  check();
  play(60);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toEqual([]);
  expect(frames).toEqual([]);
  expect(startMonitor({ game: 'kids', token: '' })).toBe(null);
});

it('ignores benign ResizeObserver loop errors in monitored performance reports while keeping real errors', () => {
  const { page, sent, play, check, stop } = monitored();
  check();
  page.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed with undelivered notifications.' }));
  page.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop limit exceeded' }));
  page.dispatchEvent(new ErrorEvent('error', { message: 'TypeError: real failure' }));
  play(20);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toHaveLength(1);
  expect(sent[0].errors).toEqual(['TypeError: real failure']);
  stop();
});

it('waits for cozyLoad.done before counting FPS so boot freezes are not averaged into gameplay', () => {
  const cozyLoad = { done: false };
  const { page, sent, play, check, stop } = monitored(undefined, { cozyLoad });

  // Boot / WASM / download freezes while cozyLoad is still active must not count or report.
  check();
  play(40, 350);
  page.document.hidden = true;
  page.document.dispatchEvent(new Event('visibilitychange'));
  page.document.hidden = false;
  page.document.dispatchEvent(new Event('visibilitychange'));
  play(20, 400);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toEqual([]);

  // Once cozyLoad finishes, counting starts cleanly without leaking the pre-ready gap.
  cozyLoad.done = true;
  check();
  play(20, 20);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toHaveLength(1);
  expect(sent[0].summary).toMatchObject({ avgFps: 50, worstMs: 20, over100: 0 });
  stop();
});

it('starts counting immediately when window.cozyLoad is absent', () => {
  const { page, sent, play, check, stop } = monitored();
  expect(page.cozyLoad).toBeUndefined();
  check();
  play(20, 20);
  page.dispatchEvent(new Event('pagehide'));
  expect(sent).toHaveLength(1);
  expect(sent[0].summary).toMatchObject({ avgFps: 50, worstMs: 20 });
  stop();
});
