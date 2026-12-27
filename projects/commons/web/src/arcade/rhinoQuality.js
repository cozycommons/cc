const levels = [
  [0.7, 512],
  [0.85, 768],
  [1, 1024],
  [1.25, 1024],
  [1.5, 1536],
];

export function rhinoQuality(renderer, sun, dpr = window.devicePixelRatio) {
  const started = performance.now();
  const frames = new Float32Array(600);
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
      const { game, source, engine, ready, bootMs, playableMs, drawCalls, triangles } = perf;
      return {
        game,
        source,
        engine,
        ready,
        bootMs,
        playableMs,
        drawCalls,
        triangles,
        frames: perf.frames,
        windowFrames: n,
        windowMs: total || null,
        avgMs: n ? total / n : null,
        avgFps: n ? (1000 * n) / total : null,
        p50Ms: sorted[Math.floor(n / 2)] ?? null,
        p95Ms: n >= 20 ? sorted[Math.floor(n * 0.95)] : null,
        p99Ms: n >= 100 ? sorted[Math.floor(n * 0.99)] : null,
        maxMs: sorted[n - 1] ?? null,
        onePctLowFps: lowMs ? 1000 / lowMs : null,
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
    stable = average <= 17.4 ? stable + 1 : 0;
    if (average > 19 && tier > 0) tier--;
    else if (stable >= 5 && tier < tiers.length - 1) tier++;
    else return;
    stable = 0;
    apply();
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
