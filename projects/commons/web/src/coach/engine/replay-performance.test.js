// @vitest-environment node
import { expect, test } from "vitest";
import * as THREE from "three";
import { replayPerformance } from "./replay-performance.js";

function setup(targetFps) {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(), new THREE.Sprite());
  const info = { memory: { geometries: 2, textures: 3 }, programs: [{}] };
  const stats = { renders: 42, world: { calls: 12 } };
  const monitor = replayPerformance(stats, scene, info, 1.5, targetFps);
  return { stats, monitor };
}

test.each([60, 120])("adaptive DPR steps down under GPU stalls at %i Hz and recovers with headroom", hz => {
  const { monitor, stats } = setup();
  let now = 0;
  function play(seconds, intervalMs, work) {
    const end = now + seconds * 1000;
    while (now < end) {
      now += intervalMs;
      stats.dpr = monitor.target(true, 1.5);
      monitor.present(now, 0, 2, 3, work, true, 1.5);
    }
  }
  play(1, 1000 / hz, 4);
  expect(stats.dpr).toBe(1.5);
  play(3, 40, 5);
  expect(stats.dpr).toBe(1);
  expect(monitor.target(false, 1.5)).toBe(1.5);
  monitor.skip();
  now += 60000;
  expect(monitor.target(true, 1.5)).toBe(1);
  play(3.5, 1000 / hz, 5);
  expect(stats.dpr).toBe(1.25);
  play(3.5, 1000 / hz, 5);
  expect(stats.dpr).toBe(1.5);
  expect(stats.p99).toBeCloseTo(1000 / hz);
});

test("GPU-bound 40 ms and 30 Hz frames drop to DPR 1 and stay there despite low JS work", () => {
  for (const intervalMs of [40, 1000 / 30]) {
    const { monitor, stats } = setup();
    let now = 0;
    for (let i = 0; i < 500; i++) {
      now += intervalMs;
      stats.dpr = monitor.target(true, 1.5);
      monitor.present(now, 0, 1, 2, 5, true, 1.5);
    }
    expect(stats.targetDpr).toBe(1);
    expect(stats.dpr).toBe(1);
  }
});

test("CPU-bound 10 ms JS that still hits cadence does not blur DPR unnecessarily", () => {
  const { monitor, stats } = setup();
  let now = 0;
  for (let i = 0; i < 360; i++) {
    now += 1000 / 120;
    monitor.target(true, 1.5);
    monitor.present(now, 0, 4, 6, 10, true, 1.5);
  }
  expect(stats.targetFps).toBe(120);
  expect(stats.targetDpr).toBe(1.5);
});

test("120 Hz display tries stepping DPR down before falling back to 60 fps and backs off oscillation", () => {
  const { monitor, stats } = setup();
  let now = 0;
  function play(seconds, intervalMs, work) {
    const end = now + seconds * 1000;
    while (now < end) {
      now += intervalMs;
      monitor.target(true, 1.5);
      monitor.present(now, 0, 1, 2, work, true, 1.5);
    }
  }
  play(1, 1000 / 120, 4);
  expect(stats.targetFps).toBe(120);
  // GPU stall to 13 ms: DPR drops before the 1200 ms fallback to 60 fps.
  play(0.95, 13, 4);
  expect(stats.targetFps).toBe(120);
  expect(stats.targetDpr).toBe(1.25);
  // Stepping up fails immediately -> recovery backoff doubles from 3 s to 6 s.
  play(3.2, 1000 / 120, 4);
  expect(stats.targetDpr).toBe(1.5);
  play(0.95, 13, 4);
  expect(stats.targetDpr).toBe(1.25);
  play(4, 1000 / 120, 4);
  expect(stats.targetDpr).toBe(1.25);
  play(2.5, 1000 / 120, 4);
  expect(stats.targetDpr).toBe(1.5);
});

test("percentiles exclude skipped gaps and retain pass counters and CPU, scene and memory data", () => {
  const { monitor, stats } = setup();
  let now = 0;
  for (let i = 0; i <= 100; i++) {
    if (i === 50) {
      monitor.skip();
      now += 60000;
      monitor.present(now, 0, 1, 3, 7, false, 1.5);
    }
    now += i;
    monitor.present(now, 0, 1, 3, 7, false, 1.5);
  }
  expect(stats).toMatchObject({
    p50: 50, p95: 95, p99: 99, simMs: 1, hudMs: 2, renderMs: 4, frameMs: 7,
    dpr: 1.5, targetDpr: 1.5, renders: 42, world: { calls: 12 },
    scene: { objects: 3, meshes: 1, sprites: 1 },
    memory: { geometries: 2, textures: 3, programs: 1 },
  });
});

test.each([
  [120, 120, 12, 6.3, 6],
  [60, 60, 24, 12.6, 12],
  [144, 120, 12, 6.3, 6],
])("%i Hz steps down on missed cadence and recovers only with work headroom", (hz, target, slowInterval, middleWork, fastWork) => {
  const { monitor, stats } = setup();
  let now = 0;
  function play(intervalMs, work, seconds) {
    const end = now + seconds * 1000;
    while (now < end) {
      monitor.target(true, 1.5);
      monitor.present(now, 0, 1, 2, work, true, 1.5);
      now += intervalMs;
    }
  }
  play(1000 / hz, fastWork, 1);
  expect(stats.targetFps).toBe(target);
  play(slowInterval, fastWork, 1.1);
  expect(stats.targetFps).toBe(target);
  expect(stats.targetDpr).toBe(1.25);
  play(1000 / hz, middleWork, 4);
  expect(stats.targetDpr).toBe(1.25);
  play(1000 / hz, fastWork, 3.5);
  expect(stats.targetDpr).toBe(1.5);
});

test("the optional quality override takes precedence over cadence", () => {
  const { monitor, stats } = setup(120);
  for (let i = 0; i <= 60; i++) monitor.present(i * 1000 / 60, 0, 1, 2, 10, true, 1.5);
  expect(stats).toMatchObject({ targetFps: 120, targetDpr: 1.25 });
});

test.each([60, 120, 144])("tiers pace playback on %i Hz without throttling paused interaction", hz => {
  const { monitor, stats } = setup();
  expect(stats).toMatchObject({ qualityTier: "120fps", targetFps: 120 });
  for (const [tier, fps] of [["low", 30], ["60fps", 60], ["120fps", 120]]) {
    monitor.setQualityTier(tier);
    expect(stats.targetFps).toBe(fps);
    let frames = 0;
    for (let i = 0; i < hz; i++) {
      if (monitor.due(i * 1000 / hz, true)) frames++;
    }
    expect(frames).toBe(tier === "120fps" ? hz : fps);
    expect(monitor.target(true, 1.5)).toBe(tier === "low" ? 1 : 1.5);
    expect(monitor.target(false, 1.5)).toBe(tier === "low" ? 1 : 1.5);
    expect(monitor.due(999, false)).toBe(true);
  }
});

test("inspect boosts paused DPR only and preserves the adaptive playback resolution", () => {
  const { monitor, stats } = setup("auto");
  let now = 0;
  for (let i = 0; i <= 120; i++) {
    now += 1000 / 120;
    monitor.present(now, 0, 1, 2, 4, true, 1.5);
  }
  for (let i = 0; i <= 80; i++) {
    now += 12;
    monitor.present(now, 0, 1, 2, 4, true, 1.5);
  }
  expect(monitor.target(true, 1.5)).toBe(1.25);
  monitor.setQualityTier("inspect");
  expect(monitor.target(false, 1.5, 3)).toBe(2);
  expect(monitor.target(false, 1.5, 1.75)).toBe(1.75);
  expect(monitor.target(true, 1.5, 3)).toBe(1.25);
  monitor.setQualityTier("balanced");
  now = 0;
  for (let i = 0; i <= 40; i++) {
    now += 24;
    monitor.present(now, 0, 1, 2, 5, true, 1.5);
  }
  expect(stats).toMatchObject({ targetFps: 60, qualityTier: "60fps", targetDpr: 1 });
  monitor.setQualityTier("unknown");
  expect(stats.qualityTier).toBe("120fps");
});

test("100 Hz displays recover DPR after a GPU stall without weakening 120 Hz stall detection", () => {
  const { monitor, stats } = setup();
  let now = 0;
  function play(seconds, intervalMs, work) {
    const end = now + seconds * 1000;
    while (now < end) {
      now += intervalMs;
      monitor.target(true, 1.5);
      monitor.present(now, 0, 1, 2, work, true, 1.5);
    }
  }
  play(1, 10, 4);
  expect(stats.targetFps).toBe(120);
  expect(stats.targetDpr).toBe(1.5);
  play(2.5, 25, 4);
  expect(stats.targetDpr).toBe(1);
  play(3.5, 10, 4);
  expect(stats.targetFps).toBe(120);
  expect(stats.targetDpr).toBe(1.25);
  play(3.5, 10, 4);
  expect(stats.targetDpr).toBe(1.5);

  // On a 120 Hz panel, 10 ms frames are still a slowdown and must not falsely recover.
  const panel120 = setup();
  now = 0;
  function play120(seconds, intervalMs, work) {
    const end = now + seconds * 1000;
    while (now < end) {
      now += intervalMs;
      panel120.monitor.target(true, 1.5);
      panel120.monitor.present(now, 0, 1, 2, work, true, 1.5);
    }
  }
  play120(1, 1000 / 120, 4);
  play120(1.1, 13, 4);
  expect(panel120.stats.targetDpr).toBe(1.25);
  play120(4, 10, 4);
  expect(panel120.stats.targetDpr).toBe(1.25);
});

test("frozen gaps leave cadence intact and a sustained refresh change resets the budget", () => {
  const { monitor, stats } = setup();
  for (let i = 0; i <= 30; i++) monitor.present(i * 8, 0, 1, 2, 6, true, 1);
  monitor.skip();
  monitor.present(8000, 0, 1, 2, 6, true, 1);
  expect(stats.targetFps).toBe(120);
  for (let i = 1; i <= 100; i++) monitor.present(8000 + i * 17, 0, 1, 2, 6, true, 1);
  expect(stats.targetFps).toBe(60);
});
