import { afterEach, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { floorTop } from '@cozy/apartment-3d/materials.js';
import { createInitialScene } from './initialScene';
import { mountPlan3D } from './plan3DScene';

const draw = vi.hoisted(() => vi.fn());
vi.mock('three', async (importOriginal) => ({
  ...await importOriginal(),
  WebGLRenderer: class {
    domElement = document.createElement('canvas');
    shadowMap = {};
    setPixelRatio() {}
    setSize() {}
    dispose() {}
    forceContextLoss() {}
    render(scene, camera) {
      scene.updateMatrixWorld();
      camera.updateMatrixWorld();
      draw(scene, camera);
    }
  },
}));

afterEach(() => {
  draw.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function animatedPlan(scene, selectedId) {
  let pending, now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('requestAnimationFrame', (fn) => { pending = fn; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { pending = null; });
  const container = document.createElement('div');
  const engine = mountPlan3D(container, { scene, selectedId }, {});
  function settle() {
    let frames = 0;
    while (pending && frames < 180) {
      const frame = pending;
      pending = null;
      now += 1000 / 60;
      frame();
      frames++;
    }
    expect(pending).toBeNull();
    return frames;
  }
  settle();
  const [world, camera] = draw.mock.calls.at(-1);
  return { container, engine, world, camera, settle };
}

const wall = { id: 'wall', type: 'wall', length: 200, thickness: 6, x: 0, y: 0 };

it.each([
  ['inside the plan', 40, [wall]],
  ['outside the plan', 1200, [wall]],
  ['on an annotation-only plan', -1200, []],
])('settles animated focus %s', (_label, x, walls) => {
  const rect = { id: 'rect', type: 'rectangle', x, y: 0, width: 20, height: 4 };
  const { engine, camera, settle } = animatedPlan({ elements: [...walls, rect], rooms: [] }, rect.id);
  engine.focusSelected();
  expect(settle()).toBeGreaterThan(1);
  const center = new Vector3(x * 0.0254, floorTop + 0.01, 0).project(camera);
  expect(center.x).toBeCloseTo(0);
  expect(center.y).toBeCloseTo(0);
  engine.dispose();
});

it('keeps an orbited view across polls and only rebuilds for changed geometry', () => {
  const scene = { elements: [wall], rooms: [] };
  const { container, engine, world, camera, settle } = animatedPlan(scene);
  const initial = camera.position.clone();
  container.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  settle();
  const position = camera.position.clone();
  const direction = camera.getWorldDirection(new Vector3());
  expect(position.distanceTo(initial)).toBeGreaterThan(0.1);
  const slab = world.getObjectByProperty('type', 'Mesh');
  const polled = { ...structuredClone(scene), viewport: { x: 20, y: 30, zoom: 2 } };
  function update(next) {
    engine.update({ scene: next });
    settle();
    expect(camera.position.distanceTo(position)).toBeLessThan(0.01);
    expect(camera.getWorldDirection(new Vector3()).distanceTo(direction)).toBeLessThan(0.002);
    return world.getObjectByProperty('type', 'Mesh');
  }
  expect(update(polled)).toBe(slab);
  expect(update({ ...polled, elements: [{ ...wall, length: 300 }] })).not.toBe(slab);
  engine.dispose();
});

it('lowers the measured front doorway returns in overview without shortening the interior partition', () => {
  let frame;
  vi.stubGlobal('requestAnimationFrame', (fn) => { frame = fn; return 1; });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 1280 }, clientHeight: { value: 701 } });
  const engine = mountPlan3D(container, { scene: createInitialScene() }, {});
  frame();
  const [world] = draw.mock.calls.at(-1);
  const walls = [];
  world.traverse((node) => { if (node.userData.roomSides) walls.push(node); });
  const returns = walls.filter((node) => /^(A91CC|A1F61|AAF7E)/.test(node.userData.elementId));
  expect(returns).toHaveLength(5);
  for (const group of returns) {
    expect(group.userData.level).toBeCloseTo(0.48);
    for (const mesh of group.children.filter((mesh) => mesh.visible)) {
      expect(mesh.position.y + mesh.scale.y / 2).toBeLessThanOrEqual(0.505001);
    }
  }
  const partition = walls.filter((node) => node.userData.elementId.startsWith('0F9D9'));
  expect(Math.max(...partition.map((node) => node.position.z + node.userData.width / 2))).toBeCloseTo(11.5175, 4);
  engine.setCutaway('full');
  frame();
  for (const group of returns) expect(group.userData.level).toBe(group.userData.height);
  engine.dispose();
});

it('picks a measured object, focuses it without rebuilding and replaces the model on document changes', () => {
  let pending;
  vi.stubGlobal('requestAnimationFrame', (fn) => { pending = fn; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { pending = null; });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const frame = () => { const fn = pending; pending = null; fn(); };
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 640 }, clientHeight: { value: 480 } });
  const onSelect = vi.fn();
  const scene = createInitialScene();
  const original = structuredClone(scene);
  const engine = mountPlan3D(container, { scene }, { onSelect });
  engine.setCameraPreset('top');
  frame();
  const [world, camera] = draw.mock.calls.at(-1);
  const canvas = container.querySelector('canvas');
  canvas.getBoundingClientRect = () => ({ width: 640, height: 480, left: 0, top: 0 });
  const fridge = scene.elements.find((e) => e.furnitureType === 'refrigerator');
  const point = new Vector3(fridge.x * 0.0254, 0.025 + fridge.objectHeight * 0.0254, fridge.y * 0.0254).project(camera);
  for (const type of ['pointerdown', 'pointerup']) {
    canvas.dispatchEvent(new MouseEvent(type, { clientX: (point.x + 1) * 320, clientY: (1 - point.y) * 240 }));
  }
  expect(onSelect).toHaveBeenCalledWith(fridge.id);
  const slab = world.getObjectByProperty('type', 'Mesh');
  const before = camera.position.clone();
  engine.update({ scene, selectedId: fridge.id });
  engine.focusSelected();
  frame();
  expect(camera.position.distanceTo(before)).toBeGreaterThan(1);
  expect(world.getObjectByProperty('type', 'Mesh')).toBe(slab);
  expect(scene).toEqual(original);
  engine.update({ scene: { elements: [], rooms: [] } });
  frame();
  expect(world.getObjectByProperty('type', 'Mesh')).not.toBe(slab);
  engine.dispose();
  expect(container.childElementCount).toBe(0);
  expect(pending).toBeNull();
});
