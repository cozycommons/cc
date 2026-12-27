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

test.each([30, 60, 120])("adaptive DPR responds to work at %i Hz and restores the playback setting", hz => {
  const { monitor, stats } = setup();
  let now = 0;
  function play(seconds, work) {
    for (let i = 0; i < hz * seconds; i++) {
      now += 1000 / hz;
      stats.dpr = monitor.target(true, 1.5);
      monitor.present(now, 0, 2, 3, work, true, 1.5);
    }
  }
  play(2, 24);
  expect(stats.dpr).toBe(1);
  expect(monitor.target(false, 1.5)).toBe(1.5);
  monitor.skip();
  now += 60000;
  expect(monitor.target(true, 1.5)).toBe(1);
  play(4, 6);
  expect(stats.dpr).toBe(1.25);
  play(3, 6);
  expect(stats.dpr).toBe(1.5);
  expect(stats.p99).toBeCloseTo(1000 / hz);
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
  [120, 120, 9, 6.3, 6],
  [60, 60, 17, 12.6, 12],
  [144, 120, 9, 6.3, 6],
])("%i Hz selects a sustained work budget and recovers only with headroom", (hz, target, slow, middle, fast) => {
  const { monitor, stats } = setup();
  let now = 0;
  function play(work, seconds) {
    for (let i = 0; i < hz * seconds; i++) {
      monitor.target(true, 1.5);
      monitor.present(now, 0, 1, 2, work, true, 1.5);
      now += 1000 / hz;
    }
  }
  play(slow, 1);
  expect(stats.targetFps).toBe(target);
  expect(stats.targetDpr).toBe(1.25);
  play(middle, 4);
  expect(stats.targetDpr).toBe(1.25);
  play(fast, 4);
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
  for (let i = 0; i <= 120; i++) monitor.present(i * 1000 / 120, 0, 1, 2, 8.6, true, 1.5);
  expect(monitor.target(true, 1.5)).toBe(1.25);
  monitor.setQualityTier("inspect");
  expect(monitor.target(false, 1.5, 3)).toBe(2);
  expect(monitor.target(false, 1.5, 1.75)).toBe(1.75);
  expect(monitor.target(true, 1.5, 3)).toBe(1.25);
  monitor.setQualityTier("balanced");
  for (let i = 0; i <= 120; i++) monitor.present(i * 1000 / 120, 0, 1, 2, 16.6, true, 1.5);
  expect(stats).toMatchObject({ targetFps: 60, qualityTier: "60fps", targetDpr: 1.25 });
  monitor.setQualityTier("unknown");
  expect(stats.qualityTier).toBe("120fps");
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
