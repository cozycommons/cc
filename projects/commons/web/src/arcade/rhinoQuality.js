const levels = [
  [0.7, 512],
  [0.85, 768],
  [1, 1024],
  [1.25, 1024],
  [1.5, 1536],
];

export function rhinoQuality(renderer, sun, dpr = window.devicePixelRatio) {
  const started = performance.now();
  const frames = new Float32Array(1200);
  const { info } = renderer;
  info.autoReset = false;
  const tiers = levels.filter(([ratio, size], i) => {
    const previous = levels[i - 1];
    return !previous || size !== previous[1] || Math.min(ratio, dpr) > previous[0];
  });
  let tier = tiers.length - 2;
  let elapsed = 0;
  let samples = 0;
  let stable = 0;
  let slow = 0;
  let last;
  let dropped = null;
  let capped = null;
  let promoted = null;
  const backoff = new Map();
  const previous = globalThis.__cozyPerf;
  const perf = {
    game: 'cousin-game',
    source: 'engine',
    engine: 'three',
    ready: false,
    bootMs: null,
    playableMs: null,
    frames: 0,
    drawCalls: 0,
    triangles: 0,
    errors: 0,
    resetWindow() {
      last = undefined;
      perf.frames = 0;
      return true;
    },
    snapshot() {
      const n = Math.min(perf.frames, frames.length);
      const sorted = frames.slice(0, n).sort();
      const total = sorted.reduce((sum, ms) => sum + ms, 0);
      const tail = sorted.subarray(n - Math.floor(n / 100));
      const lowMs = tail.length ? tail.reduce((sum, ms) => sum + ms, 0) / tail.length : null;
      const tail01 = n >= 1000 ? sorted.subarray(n - Math.floor(n / 1000)) : [];
      const low01Ms = tail01.length ? tail01.reduce((sum, ms) => sum + ms, 0) / tail01.length : null;
      let hitchesOver16 = 0;
      let hitchesOver33 = 0;
      let hitchesOver50 = 0;
      let freezesOver100 = 0;
      for (let i = 0; i < n; i++) {
        const ms = sorted[i];
        if (ms > 16.7) hitchesOver16++;
        if (ms > 33.4) hitchesOver33++;
        if (ms > 50) hitchesOver50++;
        if (ms > 100) freezesOver100++;
      }
      const { game, source, engine, ready, bootMs, playableMs, drawCalls, triangles, errors } = perf;
      return {
        game,
        source,
        engine,
        ready,
        bootMs,
        playableMs,
        drawCalls,
        triangles,
        errors,
        frames: perf.frames,
        windowFrames: n,
        windowMs: total || null,
        avgMs: n ? total / n : null,
        avgFps: n ? (1000 * n) / total : null,
        p50Ms: sorted[Math.floor(n / 2)] ?? null,
        p95Ms: n >= 20 ? sorted[Math.floor(n * 0.95)] : null,
        p99Ms: n >= 100 ? sorted[Math.floor(n * 0.99)] : null,
        maxMs: sorted[n - 1] ?? null,
        onePctLowMs: lowMs,
        onePctLowFps: lowMs ? 1000 / lowMs : null,
        pointOnePctLowFps: low01Ms ? 1000 / low01Ms : null,
        hitchesOver16,
        hitchesOver33,
        hitchesOver50,
        freezesOver100,
        pixelRatio: renderer.getPixelRatio(),
        shadowSize: sun.shadow.mapSize.x,
      };
    },
  };
  globalThis.__cozyPerf = perf;
  function apply() {
    const [ratio, size] = tiers[tier];
    const next = Math.min(dpr, ratio);
    if (renderer.getPixelRatio() !== next) renderer.setPixelRatio(next);
    sun.shadow.mapSize.set(size, size);
    sun.shadow.radius = size / 768;
  }
  apply();

  function pause() {
    last = undefined;
    elapsed = samples = stable = slow = 0;
    dropped = capped = promoted = null;
  }
  document.addEventListener('visibilitychange', pause);

  function sample(ms) {
    if (!(ms > 0)) return;
    frames[perf.frames++ % frames.length] = ms;
    elapsed += Math.min(ms, 100);
    samples++;
    slow = ms > 50 ? slow + 1 : 0;
    if (elapsed < 1000 && slow < 5) return;
    const average = elapsed / samples;
    elapsed = samples = slow = 0;
    if (dropped) {
      const prev = dropped;
      dropped = null;
      if (average >= prev.avg * 0.95) {
        tier = prev.tier;
        capped = Math.max(prev.avg, average);
        stable = 0;
        apply();
        return;
      }
    }
    if (average <= 17.4) {
      capped = null;
      stable++;
      if (promoted && ++promoted.windows >= 5) promoted = null;
      const need = backoff.get(tier + 1) ?? 5;
      if (stable >= need && tier < tiers.length - 1) {
        tier++;
        promoted = { tier, windows: 0 };
        stable = 0;
        apply();
      }
      return;
    }
    stable = 0;
    if (capped !== null) {
      if (average <= capped * 1.15) return;
      capped = null;
    }
    if (average > 19 && tier > 0) {
      if (promoted && promoted.tier === tier) {
        backoff.set(tier, Math.min(300, (backoff.get(tier) ?? 5) * 2));
        promoted = null;
      }
      dropped = { tier, avg: average };
      tier--;
      apply();
    }
  }

  return {
    loop(draw) {
      pause();
      perf.bootMs ??= performance.now() - started;
      renderer.setAnimationLoop((now) => {
        if (!document.hidden) {
          if (last !== undefined) sample(now - last);
          last = now;
        }
        info.reset();
        draw(now);
        perf.drawCalls = info.render.calls;
        perf.triangles = info.render.triangles;
        if (!perf.ready && perf.drawCalls) {
          perf.playableMs = performance.now() - started;
          perf.ready = true;
        }
      });
    },
    dispose() {
      document.removeEventListener('visibilitychange', pause);
      renderer.setAnimationLoop(null);
      if (globalThis.__cozyPerf !== perf) return;
      if (previous === undefined) delete globalThis.__cozyPerf;
      else globalThis.__cozyPerf = previous;
    },
  };
}
