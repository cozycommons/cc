function qualityTier(value) {
  if (value === 60 || value === "balanced" || value === "60fps") return "60fps";
  if (value === "30fps" || value === "low") return "low";
  return value === "inspect" ? value : "120fps";
}

export function replayPerformance(stats, scene, info, initialDpr, preference) {
  let fixed, deadline = null;
  let cadence = 0, lowRefreshMs = 0, highRefreshSeen = false;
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

  function setQualityTier(value) {
    const tier = qualityTier(value);
    fixed = value === 120 || tier === "60fps" || tier === "low";
    stats.qualityTier = tier;
    stats.targetFps = tier === "low" ? 30 : tier === "60fps" ? 60 : 120;
    cadence = lowRefreshMs = slow = fast = average = 0;
    highRefreshSeen = false;
    previous = deadline = sorted = null;
    length = cursor = 0;
  }
  setQualityTier(preference);

  function due(now, playing) {
    if (!playing || stats.targetFps === 120 || !fixed) {
      deadline = null;
      return true;
    }
    const period = 1000 / stats.targetFps;
    if (deadline != null && now < deadline - 0.75) return false;
    deadline = deadline == null || now - deadline >= period ? now + period : deadline + period;
    return true;
  }

  function target(playing, max, deviceDpr = max) {
    adaptive = Math.min(adaptive, max);
    if (!playing || max <= 1) slow = fast = average = 0;
    if (stats.qualityTier === "low") stats.targetDpr = 1;
    else if (!playing && stats.qualityTier === "inspect") stats.targetDpr = Math.min(deviceDpr, 2);
    else stats.targetDpr = playing ? adaptive : max;
    return stats.targetDpr;
  }

  function skip() {
    previous = deadline = null;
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
      lowRefreshMs = cadence >= 11 ? lowRefreshMs + interval : 0;
      // On a known fast display give DPR time to recover dropped refreshes.
      if (cadence < 11) {
        highRefreshSeen = true;
        stats.targetFps = 120;
      } else if (lowRefreshMs >= (highRefreshSeen ? 1200 : 500)) stats.targetFps = 60;
    }
    if (max <= 1 || stats.qualityTier === "low") return;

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

  return { target, skip, present, due, setQualityTier };
}
