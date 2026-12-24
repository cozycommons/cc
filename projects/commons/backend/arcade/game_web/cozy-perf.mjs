// Canonical window.__cozyPerf contract shared across all Cozy Arcade browser games.
// Supports both main-thread rAF sampling and engine/worker-pushed frame deltas without fabricating missing metrics.

const MIN_SAMPLES_P1 = 100;
const round = (n, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

export function createCozyPerf(game, {
  source = 'raf',
  maxSamples = 6000,
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  install = true,
} = {}) {
  const startedAt = now();
  const state = {
    game,
    source,
    ready: false,
    bootMs: null,
    opfsMountMs: null,
    wasmCompileMs: null,
    playableMs: null,
    coldBytes: 0,
    fetchedPaks: 0,
    frames: 0,
    errors: [],
  };

  let samples = [];
  let rafId = 0;
  let lastRafAt = 0;

  function recordFrame(deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0 || deltaMs > 60000) return;
    state.frames += 1;
    if (samples.length >= maxSamples) samples.shift();
    samples.push(deltaMs);
  }

  function summarize() {
    const n = samples.length;
    if (n === 0) {
      return {
        windowFrames: 0,
        avgFps: null,
        p50Ms: null,
        p99Ms: null,
        onePctLowFps: null,
        maxMs: null,
        hitchesOver16: 0,
      };
    }
    const sorted = [...samples].sort((a, b) => a - b);
    let sum = 0;
    let hitchesOver16 = 0;
    for (let i = 0; i < n; i += 1) {
      const v = sorted[i];
      sum += v;
      if (v > 16.7) hitchesOver16 += 1;
    }
    const avgMs = sum / n;
    const p50 = sorted[Math.min(n - 1, Math.floor(n * 0.5))];
    const p99 = n >= MIN_SAMPLES_P1 ? sorted[Math.min(n - 1, Math.floor(n * 0.99))] : null;
    let onePctLowFps = null;
    if (n >= MIN_SAMPLES_P1) {
      const tail = Math.max(1, Math.floor(n / 100));
      let tailSum = 0;
      for (let i = n - tail; i < n; i += 1) tailSum += sorted[i];
      const tailMs = tailSum / tail;
      onePctLowFps = tailMs > 0 ? round(1000 / tailMs, 1) : null;
    }
    return {
      windowFrames: n,
      avgFps: avgMs > 0 ? round(1000 / avgMs, 1) : null,
      p50Ms: round(p50, 2),
      p99Ms: p99 !== null ? round(p99, 2) : null,
      onePctLowFps,
      maxMs: round(sorted[n - 1], 2),
      hitchesOver16,
    };
  }

  function resetWindow() {
    samples = [];
    lastRafAt = 0;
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

  const api = {
    get game() { return state.game; },
    get source() { return state.source; },
    set source(v) { state.source = String(v); },
    get ready() { return state.ready; },
    set ready(v) { state.ready = Boolean(v); },
    get bootMs() { return state.bootMs; },
    set bootMs(v) { state.bootMs = v; },
    get opfsMountMs() { return state.opfsMountMs; },
    set opfsMountMs(v) { state.opfsMountMs = v; },
    get wasmCompileMs() { return state.wasmCompileMs; },
    set wasmCompileMs(v) { state.wasmCompileMs = v; },
    get playableMs() { return state.playableMs; },
    set playableMs(v) { state.playableMs = v; },
    get coldBytes() { return state.coldBytes; },
    set coldBytes(v) { state.coldBytes = Number(v) || 0; },
    get fetchedPaks() { return state.fetchedPaks; },
    set fetchedPaks(v) { state.fetchedPaks = Number(v) || 0; },
    get frames() { return state.frames; },
    get avgFps() { return summarize().avgFps; },
    get p50Ms() { return summarize().p50Ms; },
    get p99Ms() { return summarize().p99Ms; },
    get onePctLowFps() { return summarize().onePctLowFps; },
    get maxMs() { return summarize().maxMs; },
    get hitchesOver16() { return summarize().hitchesOver16; },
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
