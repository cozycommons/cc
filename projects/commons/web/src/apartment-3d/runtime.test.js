import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Texture, WebGLRenderTarget } from 'three';
import { ResourcePool } from '@cozy/apartment-3d/resources.js';
import { createScheduler } from '@cozy/apartment-3d/runtime.js';
import { createCameraRig } from '@cozy/apartment-3d/camera.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('releases detached geometry immediately and shared materials, textures and targets exactly once', () => {
  const pool = new ResourcePool();
  const target = new WebGLRenderTarget();
  const material = new MeshStandardMaterial({ map: new Texture() });
  const a = pool.track(new Mesh(new BoxGeometry(), material));
  const b = pool.track(new Mesh(new BoxGeometry(), [material, material]));
  pool.own(a, target);
  pool.own(b, target);
  const spies = [a.geometry, b.geometry, material.map, material, target].map((item) => vi.spyOn(item, 'dispose'));
  pool.disposeOwned(a);
  pool.disposeOwned(a);
  expect(spies.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0, 0, 0]);
  pool.disposeAll();
  pool.disposeAll();
  for (const spy of spies) expect(spy).toHaveBeenCalledOnce();
});

it('coalesces invalidation, sleeps when settled and pauses hidden or lost contexts', () => {
  let pending;
  vi.stubGlobal('requestAnimationFrame', (fn) => { pending = fn; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { pending = null; });
  const tick = () => { const fn = pending; pending = null; fn(); };
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const draw = vi.fn().mockReturnValueOnce(true);
  const scheduler = createScheduler(draw);
  scheduler.invalidate();
  scheduler.invalidate();
  tick();
  tick();
  expect(pending).toBeNull();
  scheduler.invalidate();
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  scheduler.invalidate();
  expect(pending).toBeNull();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  tick();
  expect(draw).toHaveBeenCalledTimes(3);
  scheduler.pause(true);
  scheduler.invalidate();
  expect(pending).toBeNull();
  scheduler.pause(false);
  scheduler.dispose();
  expect(pending).toBeNull();
});

it('fits a narrow view, reaches top, scopes keyboard controls, clamps panning and respects reduced motion', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const container = document.createElement('div');
  const camera = new PerspectiveCamera(38, 0.4);
  camera.position.set(3, 6, 8);
  const rig = createCameraRig(camera, document.createElement('canvas'), container, vi.fn());
  const bounds = { minX: -8, maxX: 8, minZ: -4, maxZ: 4, height: 3 };
  rig.setModel({ bounds, rooms: [{ id: 'room', bounds: { ...bounds, minX: 2 } }] });
  const initial = camera.position.clone();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '2' }));
  expect(camera.position.equals(initial)).toBe(true);
  container.dispatchEvent(new KeyboardEvent('keydown', { key: '2' }));
  expect(rig.controls.getPolarAngle()).toBeLessThan(0.002);
  rig.setCameraPreset('room');
  expect(rig.controls.target.x).toBeCloseTo(5);
  rig.controls.target.x = 100;
  rig.update(0.02);
  expect(rig.controls.target.x).toBe(8);
  rig.dispose();
});

it('preserves an orbited camera and target even when the model shrinks', () => {
  const camera = new PerspectiveCamera(38, 0.4);
  camera.position.set(3, 6, 8);
  const rig = createCameraRig(camera, document.createElement('canvas'), document.createElement('div'), vi.fn());
  rig.setModel({ bounds: { minX: 20, maxX: 60, minZ: -10, maxZ: 10, height: 3 }, rooms: [] });
  rig.controls.enableDamping = false;
  rig.controls.dispatchEvent({ type: 'start' });
  rig.controls.rotateLeft(0.6);
  rig.update(1 / 60);
  const position = camera.position.clone();
  const target = rig.controls.target.clone();
  rig.setModel({ bounds: { minX: -1, maxX: 1, minZ: -1, maxZ: 1, height: 2 }, rooms: [] });
  rig.update(1 / 60);
  expect(camera.position.distanceTo(position)).toBeLessThan(1e-8);
  expect(rig.controls.target.equals(target)).toBe(true);
  rig.dispose();
});

it('scales the near plane with orbit distance and keeps the projection stable at rest', () => {
  const camera = new PerspectiveCamera(38, 0.4, 0.02, 200);
  camera.position.set(3, 6, 8);
  const rig = createCameraRig(camera, document.createElement('canvas'), document.createElement('div'), vi.fn());
  rig.setModel({ bounds: { minX: -20, maxX: 20, minZ: -10, maxZ: 10, height: 3 }, rooms: [] });
  const project = vi.spyOn(camera, 'updateProjectionMatrix');
  for (const distance of [167, 50, 2]) {
    camera.position.set(0, 3, 4).setLength(distance).add(rig.controls.target);
    rig.update(1 / 60);
    expect(camera.near).toBeCloseTo(Math.max(0.02, distance / 200), 8);
    expect(camera.far).toBeGreaterThan(distance + 40);
    expect(project).toHaveBeenCalledOnce();
    project.mockClear();
    rig.update(1 / 60);
    expect(project).not.toHaveBeenCalled();
  }
  rig.dispose();
});
