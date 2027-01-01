import { afterEach, expect, it, vi } from 'vitest';
import { buildDeviceMesh, mountApartment3D } from './apartment3DScene';
import { home3DAdapter } from './home3DAdapter';
import { DEFAULT_SANDBOX_LAYOUT } from './sandboxEngine';
import { ResourcePool } from '@cozy/apartment-3d/resources.js';
import { createStudioMaterials } from '@cozy/apartment-3d/materials.js';
import { splitWalls } from '@cozy/apartment-3d/segments.js';
import { bindPicking, pickable } from '@cozy/apartment-3d/picking.js';
import { mountRuntime } from '@cozy/apartment-3d/runtime.js';

const renderers = vi.hoisted(() => []);
vi.mock('three', async (importOriginal) => {
  const three = await importOriginal();
  class WebGLRenderer {
    domElement = document.createElement('canvas');
    shadowMap = {};
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = vi.fn();
    dispose = vi.fn();
    forceContextLoss = vi.fn();
    constructor() { renderers.push(this); }
  }
  return { ...three, WebGLRenderer };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  renderers.length = 0;
});

const leak = { category: 'leak', entity_id: 'sensor.leak', x_pct: 12, y_pct: 82, state: 'dry' };

it('keeps puddles above the slab and ignores hidden parents and effect meshes', () => {
  const pool = new ResourcePool();
  const { root, refs } = buildDeviceMesh(leak, createStudioMaterials({ resources: pool }));
  pool.track(root);
  expect(refs.puddle.position.y).toBeGreaterThan(0.025);
  expect(pickable(refs.puddle)).toBe(false);
  expect(pickable(refs.selRing)).toBe(false);
  expect(pickable(refs.statusBar)).toBe(true);
  root.visible = false;
  expect(pickable(refs.statusBar)).toBe(false);
  pool.disposeAll();
});

it('opens both sides of shared boundaries and anchors the stove to the cooking pin', () => {
  const model = home3DAdapter(DEFAULT_SANDBOX_LAYOUT, { x_pct: 25, y_pct: 80 });
  const kitchen = splitWalls(model).find((s) => s.opening?.roomId === 'kitchen');
  expect(kitchen.roomSides).toEqual(['living_room', 'kitchen']);
  expect(model.metadata.anchors.stove).toEqual({ x: -4, z: 3 });
  expect(model.furniture.find((item) => item.kind === 'stove')).toMatchObject(model.metadata.anchors.stove);
});

it('rejects drags, secondary buttons and multiple pointers, and clears hover on cancel and leave', () => {
  const canvas = document.createElement('canvas');
  const select = vi.fn(), hover = vi.fn();
  const dispose = bindPicking(canvas, () => 'hit', { select, hover });
  const send = (type, x = 0, id = 1, button = 0) => canvas.dispatchEvent(Object.assign(
    new MouseEvent('pointer' + type, { clientX: x, button }), { pointerId: id, isPrimary: id === 1 },
  ));
  send('down'); send('up', 5);
  send('down'); send('move', 6); send('up');
  send('down', 0, 1, 2); send('up', 0, 1, 2);
  send('down'); send('down', 0, 2); send('up', 0, 2); send('up');
  expect(select).toHaveBeenCalledOnce();
  for (const type of ['leave', 'cancel']) {
    send('move');
    expect(hover).toHaveBeenLastCalledWith('hit');
    send(type);
    expect(hover).toHaveBeenLastCalledWith(null);
  }
  dispose();
  send('down'); send('up');
  expect(select).toHaveBeenCalledOnce();
});

it('restores full walls and keeps illumination independent of device layer visibility', () => {
  let frame;
  vi.stubGlobal('requestAnimationFrame', (fn) => { frame = fn; return 1; });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const container = document.createElement('div');
  const devices = Array.from({ length: 8 }, (_, i) => ({
    ...leak, entity_id: 'light.' + i, category: 'light', state: 'on', attributes: { brightness: i * 10, kelvin: 2400 },
  }));
  const props = { layout: DEFAULT_SANDBOX_LAYOUT, devices, selectedId: 'light.1' };
  const engine = mountApartment3D(container, props);
  frame();
  const scene = renderers.at(-1).render.mock.calls[0][0];
  const lights = scene.children.filter((item) => item.isPointLight);
  expect(lights).toHaveLength(4);
  expect(lights[0].intensity).toBeCloseTo(0.99);
  expect(lights[0].color.getHex()).toBe(0xffb35c);
  const front = scene.getObjectByProperty('type', 'Scene').children.at(-1).children
    .find((child) => child.userData.elementId === 'kitchen/south');
  expect(front.userData.level).toBeCloseTo(0.48);
  engine.setCutaway('full');
  frame();
  expect(front.userData.level).toBeCloseTo(front.userData.height);
  const before = lights.map((light) => light.intensity);
  engine.update({ ...props, layer: 'air' });
  expect(lights.map((light) => light.intensity)).toEqual(before);
  const sun = scene.children.find((item) => item.castShadow);
  for (const [home_mode, intensity] of [['Sleep', 0.25], ['Away', 1.55], ['Movie', 0.42], ['Home', 2.5]]) {
    engine.update({ ...props, summary: { home_mode } });
    expect(sun.intensity).toBe(intensity);
  }
  engine.dispose();
});

it('updates the model and HUD when the system scheme or an explicit app override changes', async () => {
  let frame;
  vi.stubGlobal('requestAnimationFrame', (fn) => { frame = fn; return 1; });
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', (query) => query.includes('color-scheme') ? media : { matches: false });
  const shell = document.createElement('section'), container = document.createElement('div');
  shell.appendChild(container);
  const engine = mountApartment3D(container, { layout: DEFAULT_SANDBOX_LAYOUT, devices: [] });
  frame();
  const scene = renderers.at(-1).render.mock.calls[0][0];
  const tile = scene.children.at(-1).children.find((mesh) => mesh.userData.tiled);
  const original = tile.material.color.clone();
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  expect(shell.dataset.studio).toBe('dark');
  expect(tile.material.color.equals(original)).toBe(false);
  shell.dataset.theme = 'light';
  await Promise.resolve();
  expect(shell.dataset.studio).toBe('light');
  expect(tile.material.color.equals(original)).toBe(true);
  engine.dispose();
});

it('cleans partial startup, disposes rebuilt resources, diffs labels and handles lost contexts across mounts', () => {
  let frame;
  vi.stubGlobal('requestAnimationFrame', (fn) => { frame = fn; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { frame = null; });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 640 }, clientHeight: { value: 480 } });
  expect(() => mountRuntime(container, {}, () => { throw new Error('setup'); })).toThrow('setup');
  expect(container.childElementCount).toBe(0);
  const pools = [];
  const original = ResourcePool.prototype.disposeAll;
  vi.spyOn(ResourcePool.prototype, 'disposeAll').mockImplementation(function () {
    original.call(this);
    pools.push(this);
  });
  for (let i = 0; i < 3; i++) {
    const props = { layout: DEFAULT_SANDBOX_LAYOUT, devices: [leak] };
    const callbacks = { onRoomLabels: vi.fn(), onContextLost: vi.fn(), onContextRestored: vi.fn() };
    const engine = mountApartment3D(container, props, callbacks);
    frame();
    const scene = renderers.at(-1).render.mock.calls[0][0];
    const device = scene.getObjectByProperty('type', 'Scene').children.find((g) => g.children[0]?.userData.entityId);
    const geometry = vi.spyOn(device.children[0].children[0].geometry, 'dispose');
    const slab = vi.spyOn(scene.children.at(-1).children[1].geometry, 'dispose');
    engine.update({ ...props, layer: 'climate' });
    expect(device.children[0].visible).toBe(false);
    frame();
    expect(callbacks.onRoomLabels).toHaveBeenCalledOnce();
    engine.update({ layout: { rooms: [] }, devices: [] });
    expect(geometry).toHaveBeenCalledOnce();
    expect(slab).toHaveBeenCalledOnce();
    const canvas = container.firstChild;
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    expect(callbacks.onContextLost).toHaveBeenCalledOnce();
    expect(frame).toBeNull();
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(callbacks.onContextRestored).toHaveBeenCalledOnce();
    engine.dispose();
    engine.dispose();
    expect(geometry).toHaveBeenCalledOnce();
    expect(container.childElementCount).toBe(0);
  }
  expect(pools.map((p) => p.counts.size)).toEqual([0, 0, 0]);
  for (const renderer of renderers) expect(renderer.dispose).toHaveBeenCalledOnce();
});
