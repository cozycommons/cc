export function replayPerformance(stats, scene, info, initialDpr) {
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
    dpr: initialDpr, targetDpr: initialDpr,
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
    if (!playing || max <= 1 || interval >= 200) return;

    // Measure work against the 60 fps budget. Waiting for vsync is not work.
    average = average ? 0.9 * average + 0.1 * stats.frameMs : stats.frameMs;
    slow = average > 1000 / 60 ? slow + interval : 0;
    fast = average < 13 ? fast + interval : 0;
    if (slow >= 800 || fast >= 3000) {
      adaptive = Math.max(1, Math.min(max, adaptive + (slow >= 800 ? -0.25 : 0.25)));
      stats.targetDpr = adaptive;
      slow = fast = average = 0;
    }
  }

  return { target, skip, present };
}
