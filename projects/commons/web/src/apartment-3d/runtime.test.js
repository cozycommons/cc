import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Texture, WebGLRenderTarget } from 'three';
import { ResourcePool } from './resources';
import { createScheduler } from './runtime';
import { createCameraRig } from './camera';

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
