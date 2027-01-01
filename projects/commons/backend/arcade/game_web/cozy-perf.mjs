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
  avgMs: null,
  p50Ms: null,
  p95Ms: null,
  p99Ms: null,
  onePctLowMs: null,
  onePctLowFps: null,
  pointOnePctLowFps: null,
  maxMs: null,
  hitchesOver16: null,
  hitchesOver33: null,
  hitchesOver50: null,
  freezesOver100: null,
});

const EMPTY_WORK = Object.freeze({
  workP50Ms: null,
  workP99Ms: null,
});

export function createCozyPerf(game, {
  source = 'raf',
  map = null,
  engine = null,
  maxSamples = 6000,
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  install = true,
} = {}) {
  const capacity = Math.max(1, Math.floor(maxSamples));
  const startedAt = now();
  const optionalString = (v) => (v === null || v === undefined || v === '' ? null : String(v));
  const state = {
    game,
    source,
    map: optionalString(map),
    engine: optionalString(engine),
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

  const workRing = new Float64Array(capacity);
  const workScratch = new Float64Array(capacity);
  let workWriteIdx = 0;
  let workSampleCount = 0;
  let workDirty = false;
  let workCached = EMPTY_WORK;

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

  function recordWork(workMs) {
    if (!Number.isFinite(workMs) || workMs < 0 || workMs > 60000) return;
    workRing[workWriteIdx] = workMs;
    workWriteIdx = (workWriteIdx + 1) % capacity;
    if (workSampleCount < capacity) workSampleCount += 1;
    workDirty = true;
  }

  function summarizeWork() {
    if (!workDirty) return workCached;
    workDirty = false;
    const n = workSampleCount;
    if (n === 0) {
      workCached = EMPTY_WORK;
      return workCached;
    }
    const view = workScratch.subarray(0, n);
    view.set(n === capacity ? workRing : workRing.subarray(0, n));
    view.sort();
    const pct = (p) => view[Math.min(n - 1, Math.floor(n * p))];
    workCached = {
      workP50Ms: round(pct(0.5), 2),
      workP99Ms: n >= MIN_SAMPLES_P1 ? round(pct(0.99), 2) : null,
    };
    return workCached;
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
    const tailMeanMs = (divisor) => {
      const tail = Math.max(1, Math.floor(n / divisor));
      let tailSum = 0;
      for (let i = n - tail; i < n; i += 1) tailSum += view[i];
      return tailSum / tail;
    };
    const onePctMs = n >= MIN_SAMPLES_P1 ? tailMeanMs(100) : null;
    const pointOnePctMs = n >= MIN_SAMPLES_P01 ? tailMeanMs(1000) : null;
    cached = {
      windowFrames: n,
      windowMs: Math.round(sum),
      avgFps: avgMs > 0 ? round(1000 / avgMs, 1) : null,
      avgMs: round(avgMs, 2),
      p50Ms: round(pct(0.5), 2),
      p95Ms: n >= MIN_SAMPLES_P95 ? round(pct(0.95), 2) : null,
      p99Ms: n >= MIN_SAMPLES_P1 ? round(pct(0.99), 2) : null,
      onePctLowMs: onePctMs !== null ? round(onePctMs, 2) : null,
      onePctLowFps: onePctMs !== null && onePctMs > 0 ? round(1000 / onePctMs, 1) : null,
      pointOnePctLowFps: pointOnePctMs !== null && pointOnePctMs > 0 ? round(1000 / pointOnePctMs, 1) : null,
      maxMs: round(view[n - 1], 2),
      hitchesOver16,
      hitchesOver33,
      hitchesOver50,
      freezesOver100,
    };
    return cached;
  }

  function resetWindow() {
    state.frames = 0;
    writeIdx = 0;
    sampleCount = 0;
    dirty = false;
    cached = EMPTY_SUMMARY;
    workWriteIdx = 0;
    workSampleCount = 0;
    workDirty = false;
    workCached = EMPTY_WORK;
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
    get map() { return state.map; },
    set map(v) { state.map = optionalString(v); },
    get engine() { return state.engine; },
    set engine(v) { state.engine = optionalString(v); },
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
    get avgMs() { return summarize().avgMs; },
    get p50Ms() { return summarize().p50Ms; },
    get p95Ms() { return summarize().p95Ms; },
    get p99Ms() { return summarize().p99Ms; },
    get onePctLowMs() { return summarize().onePctLowMs; },
    get onePctLowFps() { return summarize().onePctLowFps; },
    get pointOnePctLowFps() { return summarize().pointOnePctLowFps; },
    get workP50Ms() { return summarizeWork().workP50Ms; },
    get workP99Ms() { return summarizeWork().workP99Ms; },
    get maxMs() { return summarize().maxMs; },
    get hitchesOver16() { return summarize().hitchesOver16; },
    get hitchesOver33() { return summarize().hitchesOver33; },
    get hitchesOver50() { return summarize().hitchesOver50; },
    get freezesOver100() { return summarize().freezesOver100; },
    get errors() { return [...state.errors]; },
    recordFrame,
    recordWork,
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
        ...summarizeWork(),
      };
    },
  };

  if (install && typeof globalThis === 'object') globalThis.__cozyPerf = api;
  return api;
}
