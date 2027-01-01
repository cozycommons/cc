// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { PCFShadowMap, PMREMGenerator, Scene, Vector3, WebGLRenderTarget } from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { localLights, studioLights } from '@cozy/apartment-3d/lighting.js';
import { ResourcePool } from '@cozy/apartment-3d/resources.js';

afterEach(() => vi.restoreAllMocks());

it('uses one daylight shadow caster and skips environment baking on a mock renderer', () => {
  const scene = new Scene(), resources = new ResourcePool(), renderer = { shadowMap: {} };
  const { sun } = studioLights(scene, renderer, resources);
  expect(renderer.shadowMap).toMatchObject({ enabled: true, type: PCFShadowMap });
  expect(scene.children.filter((item) => item.castShadow)).toEqual([sun]);
  expect(sun.shadow.mapSize.toArray()).toEqual([1024, 1024]);
  expect(scene.environment).toBeNull();
  resources.disposeAll();
});

it('keeps the shadow frustum tight after a bounds change', () => {
  const resources = new ResourcePool();
  const lights = studioLights(new Scene(), { shadowMap: {} }, resources);
  for (const [minX, maxX, minZ, maxZ, height] of [[100, 118, -90, -86, 3], [-5, 5, 10, 61, 7]]) {
    lights.place({ minX, maxX, minZ, maxZ, height });
    const corners = [];
    for (const x of [minX, maxX]) for (const y of [0, height]) for (const z of [minZ, maxZ]) {
      const v = new Vector3(x, y, z).project(lights.sun.shadow.camera);
      corners.push(v);
      expect(v.toArray().every((value) => Math.abs(value) < 1)).toBe(true);
    }
    for (const axis of ['x', 'y']) expect(Math.max(...corners.map((v) => v[axis]))).toBeGreaterThan(0.8);
  }
  resources.disposeAll();
});

it('bakes once across plan changes and releases the environment target on disposal', () => {
  const scene = new Scene(), resources = new ResourcePool(), target = new WebGLRenderTarget();
  const bake = vi.spyOn(PMREMGenerator.prototype, 'fromScene').mockReturnValue(target);
  const room = vi.spyOn(RoomEnvironment.prototype, 'dispose');
  const generator = vi.spyOn(PMREMGenerator.prototype, 'dispose');
  const release = vi.spyOn(target, 'dispose');
  const lights = studioLights(scene, { isWebGLRenderer: true, getContext: () => ({}), setRenderTarget: vi.fn(), shadowMap: {} }, resources);
  for (const maxX of [10, 15]) lights.place({ minX: 0, minZ: 0, maxX, maxZ: 7, height: 3 });
  expect(scene.environment).toBe(target.texture);
  expect(bake).toHaveBeenCalledOnce();
  expect(room).toHaveBeenCalledOnce();
  expect(generator).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  resources.disposeAll();
  expect(release).toHaveBeenCalledOnce();
});

it('prioritizes the selected lit source then the brightest three, with no shadow casters', () => {
  const scene = new Scene();
  const sync = localLights(scene);
  const sources = Array.from({ length: 9 }, (_, id) => ({
    id, intensity: id, position: new Vector3(id, 0, 0), color: 0xffc188,
  }));
  sync(sources, 1);
  expect(scene.children.map((light) => light.intensity)).toEqual([1, 8, 7, 6]);
  expect(scene.children.every((light) => light.isPointLight && !light.castShadow)).toBe(true);
  sync(sources.slice(0, 2), 0);
  expect(scene.children.map((light) => light.intensity)).toEqual([1, 0, 0, 0]);
});
