function qualityTier(value) {
  if (value === 60 || value === "balanced" || value === "60fps") return "60fps";
  if (value === "30fps" || value === "low") return "low";
  return value === "inspect" ? value : "120fps";
}

export function replayPerformance(stats, scene, info, initialDpr, preference) {
  let fixed, deadline = null;
  let cadence = 0, minHighCadence = Infinity, lowRefreshMs = 0, highRefreshSeen = false;
  const intervals = new Float32Array(180);
  let length = 0, cursor = 0, sorted = null, previous = null;
  let adaptive = initialDpr, slow = 0, fast = 0;
  let intervalAvg = 0, workAvg = 0;
  let recoveryMs = 3000, sinceStepUp = Infinity;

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
    cadence = lowRefreshMs = slow = fast = intervalAvg = workAvg = 0;
    minHighCadence = Infinity;
    recoveryMs = 3000;
    sinceStepUp = Infinity;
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
    if (!playing || max <= 1) slow = fast = intervalAvg = workAvg = 0;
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
      if (cadence < 11) {
        highRefreshSeen = true;
        if (cadence < minHighCadence) minHighCadence = cadence;
        if (stats.targetFps !== 120) {
          stats.targetFps = 120;
          slow = fast = intervalAvg = workAvg = 0;
        }
      } else if (!highRefreshSeen && lowRefreshMs >= 500 && stats.targetFps !== 60) {
        stats.targetFps = 60;
        slow = fast = intervalAvg = workAvg = 0;
      }
    }

    if (max > 1 && stats.qualityTier !== "low") {
      const highRefresh = stats.targetFps === 120;
      const period = highRefresh && !fixed && minHighCadence < 11
        ? Math.max(1000 / 120, minHighCadence)
        : 1000 / stats.targetFps;
      intervalAvg = intervalAvg ? 0.9 * intervalAvg + 0.1 * interval : interval;
      workAvg = workAvg ? 0.9 * workAvg + 0.1 * stats.frameMs : stats.frameMs;
      if (sinceStepUp < Infinity) {
        sinceStepUp += interval;
        if (sinceStepUp >= 6000) {
          recoveryMs = 3000;
          sinceStepUp = Infinity;
        }
      }
      // Presented frame intervals capture both GPU stalls and CPU misses.
      slow = intervalAvg > period * 1.3 ? slow + interval : 0;
      fast = intervalAvg <= period * 1.1 && workAvg < (highRefresh ? 6.2 : 12.5) ? fast + interval : 0;
      if (slow >= 800) {
        const next = Math.max(1, adaptive - 0.25);
        if (next < adaptive) {
          if (sinceStepUp < 4000) recoveryMs = Math.min(24000, recoveryMs * 2);
          sinceStepUp = Infinity;
          adaptive = next;
          stats.targetDpr = adaptive;
          lowRefreshMs = 0;
        }
        slow = fast = intervalAvg = workAvg = 0;
      } else if (fast >= recoveryMs) {
        const next = Math.min(max, adaptive + 0.25);
        if (next > adaptive) {
          adaptive = next;
          stats.targetDpr = adaptive;
          sinceStepUp = 0;
        }
        slow = fast = intervalAvg = workAvg = 0;
      }
    }

    // Evaluate DPR before dropping a known 120 Hz display down to 60 fps.
    if (!fixed && highRefreshSeen && lowRefreshMs >= 1200 && stats.targetFps !== 60) {
      stats.targetFps = 60;
      slow = fast = intervalAvg = workAvg = 0;
    }
  }

  return { target, skip, present, due, setQualityTier };
}
