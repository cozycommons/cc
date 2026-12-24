// Canonical window.__cozyPerf contract shared across all Cozy Arcade browser games.
// Uses a zero-allocation circular Float64Array ring buffer and cached typed-array summary.

const MIN_SAMPLES_P95 = 20;
const MIN_SAMPLES_P1 = 100;
const MIN_SAMPLES_P01 = 1000;
const round = (n, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

const EMPTY_SUMMARY = Object.freeze({
  windowFrames: 0,
  windowMs: null,
  avgFps: null,
  p50Ms: null,
  p95Ms: null,
  p99Ms: null,
  onePctLowFps: null,
  pointOnePctLowFps: null,
  maxMs: null,
  hitchesOver16: null,
  hitchesOver33: null,
  hitchesOver50: null,
  freezesOver100: null,
});

export function createCozyPerf(game, {
  source = 'raf',
  maxSamples = 6000,
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  install = true,
} = {}) {
  const capacity = Math.max(1, Math.floor(maxSamples));
  const startedAt = now();
  const state = {
    game,
    source,
    ready: false,
    bootMs: null,
    opfsMountMs: null,
    wasmFetchMs: null,
    wasmCompileMs: null,
    playableMs: null,
    coldBytes: null,
    fetchedPaks: null,
    frames: 0,
    errors: [],
  };

  const ring = new Float64Array(capacity);
  const scratch = new Float64Array(capacity);
  let writeIdx = 0;
  let sampleCount = 0;
  let dirty = false;
  let cached = EMPTY_SUMMARY;
  let rafId = 0;
  let lastRafAt = 0;

  function recordFrame(deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0 || deltaMs > 60000) return;
    state.frames += 1;
    ring[writeIdx] = deltaMs;
    writeIdx = (writeIdx + 1) % capacity;
    if (sampleCount < capacity) sampleCount += 1;
    dirty = true;
  }

  function summarize() {
    if (!dirty) return cached;
    dirty = false;
    const n = sampleCount;
    if (n === 0) {
      cached = EMPTY_SUMMARY;
      return cached;
    }
    const view = scratch.subarray(0, n);
    view.set(n === capacity ? ring : ring.subarray(0, n));
    view.sort();
    let sum = 0;
    let hitchesOver16 = 0;
    let hitchesOver33 = 0;
    let hitchesOver50 = 0;
    let freezesOver100 = 0;
    for (let i = 0; i < n; i += 1) {
      const v = view[i];
      sum += v;
      if (v > 16.7) hitchesOver16 += 1;
      if (v > 33.4) hitchesOver33 += 1;
      if (v > 50.0) hitchesOver50 += 1;
      if (v > 100.0) freezesOver100 += 1;
    }
    const avgMs = sum / n;
    const pct = (p) => view[Math.min(n - 1, Math.floor(n * p))];
    const tailLowFps = (divisor) => {
      const tail = Math.max(1, Math.floor(n / divisor));
      let tailSum = 0;
      for (let i = n - tail; i < n; i += 1) tailSum += view[i];
      const tailMs = tailSum / tail;
      return tailMs > 0 ? round(1000 / tailMs, 1) : null;
    };
    cached = {
      windowFrames: n,
      windowMs: Math.round(sum),
      avgFps: avgMs > 0 ? round(1000 / avgMs, 1) : null,
      p50Ms: round(pct(0.5), 2),
      p95Ms: n >= MIN_SAMPLES_P95 ? round(pct(0.95), 2) : null,
      p99Ms: n >= MIN_SAMPLES_P1 ? round(pct(0.99), 2) : null,
      onePctLowFps: n >= MIN_SAMPLES_P1 ? tailLowFps(100) : null,
      pointOnePctLowFps: n >= MIN_SAMPLES_P01 ? tailLowFps(1000) : null,
      maxMs: round(view[n - 1], 2),
      hitchesOver16,
      hitchesOver33,
      hitchesOver50,
      freezesOver100,
    };
    return cached;
  }

  function resetWindow() {
    writeIdx = 0;
    sampleCount = 0;
    dirty = false;
    cached = EMPTY_SUMMARY;
    lastRafAt = 0;
    return true;
  }

  function mark(field, elapsedMs = now() - startedAt) {
    if (field in state) state[field] = round(elapsedMs, 1);
    if (field === 'playableMs') state.ready = true;
  }

  function addError(message) {
    if (state.errors.length < 50) state.errors.push(String(message));
  }

  function startRaf() {
    if (rafId || typeof globalThis.requestAnimationFrame !== 'function') return;
    lastRafAt = 0;
    const tick = (ts) => {
      if (lastRafAt > 0) recordFrame(ts - lastRafAt);
      lastRafAt = ts;
      rafId = globalThis.requestAnimationFrame(tick);
    };
    rafId = globalThis.requestAnimationFrame(tick);
  }

  function stopRaf() {
    if (rafId && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(rafId);
    }
    rafId = 0;
    lastRafAt = 0;
  }

  const optionalNumber = (v) => (v === null || v === undefined ? null : (Number.isFinite(Number(v)) ? Number(v) : null));

  const api = {
    get game() { return state.game; },
    get source() { return state.source; },
    set source(v) { state.source = String(v); },
    get ready() { return state.ready; },
    set ready(v) { state.ready = Boolean(v); },
    get bootMs() { return state.bootMs; },
    set bootMs(v) { state.bootMs = optionalNumber(v); },
    get opfsMountMs() { return state.opfsMountMs; },
    set opfsMountMs(v) { state.opfsMountMs = optionalNumber(v); },
    get wasmFetchMs() { return state.wasmFetchMs; },
    set wasmFetchMs(v) { state.wasmFetchMs = optionalNumber(v); },
    get wasmCompileMs() { return state.wasmCompileMs; },
    set wasmCompileMs(v) { state.wasmCompileMs = optionalNumber(v); },
    get playableMs() { return state.playableMs; },
    set playableMs(v) { state.playableMs = optionalNumber(v); },
    get coldBytes() { return state.coldBytes; },
    set coldBytes(v) { state.coldBytes = optionalNumber(v); },
    get fetchedPaks() { return state.fetchedPaks; },
    set fetchedPaks(v) { state.fetchedPaks = optionalNumber(v); },
    get frames() { return state.frames; },
    get windowFrames() { return sampleCount; },
    get windowMs() { return summarize().windowMs; },
    get avgFps() { return summarize().avgFps; },
    get p50Ms() { return summarize().p50Ms; },
    get p95Ms() { return summarize().p95Ms; },
    get p99Ms() { return summarize().p99Ms; },
    get onePctLowFps() { return summarize().onePctLowFps; },
    get pointOnePctLowFps() { return summarize().pointOnePctLowFps; },
    get maxMs() { return summarize().maxMs; },
    get hitchesOver16() { return summarize().hitchesOver16; },
    get hitchesOver33() { return summarize().hitchesOver33; },
    get hitchesOver50() { return summarize().hitchesOver50; },
    get freezesOver100() { return summarize().freezesOver100; },
    get errors() { return [...state.errors]; },
    recordFrame,
    mark,
    addError,
    startRaf,
    stopRaf,
    resetWindow,
    snapshot() {
      return {
        ...state,
        errors: [...state.errors],
        ...summarize(),
      };
    },
  };

  if (install && typeof globalThis === 'object') globalThis.__cozyPerf = api;
  return api;
}
