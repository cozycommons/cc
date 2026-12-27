export function replayPerformance(stats, scene, info, initialDpr, targetFps) {
  const fixed = targetFps === 60 || targetFps === 120;
  let cadence = 0, lowRefreshMs = 0;
  const intervals = new Float32Array(180);
  let length = 0, cursor = 0, sorted = null, previous = null;
  let adaptive = initialDpr, slow = 0, fast = 0, average = 0;

  function percentile(p) {
    if (!length) return 0;
    sorted ??= intervals.slice(0, length).sort();
    return sorted[Math.ceil(length * p) - 1];
  }

  Object.assign(stats, {
    frameMs: 0, simMs: 0, hudMs: 0, renderMs: 0,
    dpr: initialDpr, targetDpr: initialDpr, targetFps: fixed ? targetFps : 60,
    memory: { geometries: 0, textures: 0, programs: 0 },
  });
  Object.defineProperties(stats, {
    p50: { enumerable: true, get: () => percentile(0.50) },
    p95: { enumerable: true, get: () => percentile(0.95) },
    p99: { enumerable: true, get: () => percentile(0.99) },
    scene: { enumerable: true, get() {
      let objects = 0, meshes = 0, sprites = 0;
      scene.traverse(object => {
        objects++;
        if (object.isMesh) meshes++;
        if (object.isSprite) sprites++;
      });
      return { objects, meshes, sprites };
    } },
  });

  function target(playing, max) {
    adaptive = Math.min(adaptive, max);
    if (!playing || max <= 1) slow = fast = average = 0;
    stats.targetDpr = playing ? adaptive : max;
    return stats.targetDpr;
  }

  function skip() {
    previous = null;
  }

  function present(now, start, hudStart, renderStart, end, playing, max) {
    stats.simMs = hudStart - start;
    stats.hudMs = renderStart - hudStart;
    stats.renderMs = end - renderStart;
    stats.frameMs = end - start;
    stats.memory.geometries = info.memory.geometries;
    stats.memory.textures = info.memory.textures;
    stats.memory.programs = info.programs?.length ?? 0;
    const interval = previous == null ? 0 : now - previous;
    previous = now;
    if (interval <= 0) return;
    intervals[cursor] = interval;
    cursor = (cursor + 1) % intervals.length;
    length = Math.min(length + 1, intervals.length);
    sorted = null;
    if (!playing || interval >= 200) return;
    if (!fixed) {
      cadence = cadence ? 0.92 * cadence + 0.08 * interval : interval;
      // Give DPR time to respond to dropped refreshes before relaxing the budget.
      lowRefreshMs = cadence >= 11 ? lowRefreshMs + interval : 0;
      if (cadence < 11) stats.targetFps = 120;
      else if (lowRefreshMs >= 1200) stats.targetFps = 60;
    }
    if (max <= 1) return;

    const highRefresh = stats.targetFps === 120;
    average = average ? 0.9 * average + 0.1 * stats.frameMs : stats.frameMs;
    slow = average > (highRefresh ? 8.5 : 1000 / 60) ? slow + interval : 0;
    fast = average < (highRefresh ? 6.2 : 12.5) ? fast + interval : 0;
    if (slow >= 800 || fast >= 3000) {
      adaptive = Math.max(1, Math.min(max, adaptive + (slow >= 800 ? -0.25 : 0.25)));
      stats.targetDpr = adaptive;
      slow = fast = average = 0;
    }
  }

  return { target, skip, present };
}
