import { expect, test, vi } from "vitest";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { followCamera, observerMotion } from "./replay-camera.js";
import { createGroundProbe } from "./replay-ground.js";

test.each([30, 60, 120])("orbit settles in the same wall time at %i Hz, regardless of input events", hz => {
  const camera = new THREE.PerspectiveCamera();
  camera.position.z = 4;
  const controls = new OrbitControls(camera, document.createElement("canvas"));
  const motion = observerMotion(controls);
  for (let i = 0; i < hz; i++) controls.rotateLeft(1 / hz);
  expect(controls.getAzimuthalAngle()).toBeCloseTo(0);
  let frames = 0;
  while (frames < 2 * hz && controls.getAzimuthalAngle() > -0.9) {
    motion.update(1 / hz);
    frames++;
  }
  const expected = Math.log(0.1) / Math.log(0.95) / 60;
  expect(Math.abs(frames / hz / expected - 1)).toBeLessThan(0.1);
  motion.cut();
  const angle = controls.getAzimuthalAngle();
  for (let i = 0; i < hz; i++) motion.update(1 / hz);
  expect(controls.getAzimuthalAngle()).toBeCloseTo(angle, 10);
  controls.dispose();
});

function corridor() {
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1);
  camera.position.z = 4;
  const target = new THREE.Vector3(), out = new THREE.Vector3();
  const ground = createGroundProbe(), chase = followCamera();
  function block(x = 0, y = 0, z = 2) {
    const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 0.2));
    wall.position.set(x, y, z);
    ground.indexWalls([wall]);
    return wall;
  }
  function resolve(dt, player = "one") {
    return chase.resolve(camera, target, ground, player, dt, out) ? out.z : camera.position.z;
  }
  return { camera, target, ground, chase, block, resolve };
}

test.each([30, 60, 120])("collision clamps immediately and releases over real time at %i Hz", hz => {
  const { camera, ground, chase, block, resolve } = corridor();
  expect(resolve(0)).toBe(4);
  block();
  expect(resolve(0)).toBeCloseTo(1.6);
  ground.clear();
  for (let i = 0; i < hz / 2; i++) resolve(1 / hz);
  expect(resolve(0)).toBeCloseTo(4 - 2.4 * Math.exp(-0.5 / 0.16), 6);
  expect(chase.releasing).toBe(true);
  block(0, 0, 1);
  expect(resolve(0)).toBeCloseTo(0.9 * 0.7);
  expect(camera.position.z).toBe(4);
});

test.each([[0.59, 0], [-0.59, 0], [0, 0.54], [0.59, 0.54]])(
  "near-plane probes clear a wall or ceiling missed by the center at (%f, %f)", (x, y) => {
    const { camera, ground, block, resolve } = corridor();
    const wall = block(x, y);
    const raycast = vi.spyOn(wall, "raycast");
    const cast = vi.spyOn(ground, "rayDistance");
    expect(resolve(0)).toBeCloseTo(1.6);
    expect(resolve(0)).toBeCloseTo(1.6);
    expect(cast).toHaveBeenCalledTimes(5);
    camera.position.z += 0.1;
    resolve(0);
    expect(cast).toHaveBeenCalledTimes(10);
    expect(new Set(cast.mock.calls.map(([ray]) => ray)).size).toBe(1);
    expect(raycast).not.toHaveBeenCalled();
  },
);

test.each(["seek", "switch", "teleport"])("%s discards the previous blocked arm immediately", cut => {
  const { camera, target, ground, chase, block, resolve } = corridor();
  block();
  expect(resolve(0)).toBeCloseTo(1.6);
  ground.clear();
  if (cut === "seek") chase.reset();
  if (cut === "teleport") camera.position.x = target.x = 4.5;
  expect(resolve(0, cut === "switch" ? "two" : "one")).toBe(4);
  expect(chase.releasing).toBe(false);
});

test("camera rays cross grid boundaries in both directions and stop at instanced walls", () => {
  const ground = createGroundProbe();
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.2, 4, 4), new THREE.MeshBasicMaterial(), 2);
  mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-5, 0, -5));
  mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(5, 0, 5));
  ground.indexWalls([mesh]);
  const ray = new THREE.Ray();
  for (const sign of [-1, 1]) {
    ray.direction.set(sign, 0, sign).normalize();
    expect(ground.rayDistance(ray, 4)).toBe(4);
    expect(ground.rayDistance(ray, 10)).toBeCloseTo(4.9 * Math.SQRT2);
  }
  ray.direction.set(0, 1, 0);
  expect(ground.rayDistance(ray, 10)).toBe(10);
});
