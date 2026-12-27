import { expect, test } from "vitest";
import * as THREE from "three";
import { replayPerformance } from "./replay-performance.js";

function setup() {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(), new THREE.Sprite());
  const info = { memory: { geometries: 2, textures: 3 }, programs: [{}] };
  const stats = { renders: 42, world: { calls: 12 } };
  const monitor = replayPerformance(stats, scene, info, 1.5);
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
