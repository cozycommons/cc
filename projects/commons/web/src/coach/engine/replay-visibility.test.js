import { afterEach, expect, test, vi } from "vitest";
import * as THREE from "three";
import { coachFetch } from "./coachBridge.js";
import { cs2 } from "./cs2-viewer.js";
import { createMap } from "./valorant-map.js";
import { labelOcclusion, withCameraActors } from "./replay-visibility.js";

vi.mock("./coachBridge.js", () => ({ coachFetch: vi.fn(), registerBridgeCacheClearer: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

test("each Source camera sees through its own line of sight and restores every body", () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    createRadialGradient: () => ({ addColorStop() {} }), fillRect() {},
  });
  const effects = cs2.sourceEffects(new THREE.Scene());
  const round = { grenades: [{ kind: "smoke", at: [0, 0, 0], t: 0, end: 10 }] };
  effects.update(round, 2);
  const actors = new Map();
  function actor(id, x, z, visible = true) {
    const body = new THREE.Group();
    body.position.set(x, 1.25, z);
    body.visible = visible;
    actors.set(id, { body, hasPose: true });
    return body.position;
  }
  const main = actor("main", -8, 0, false);
  const pip = actor("pip", 0, 8);
  actor("east", 8, 0);
  actor("south", 0, -8);
  actor("hidden", -8, -8, false);
  const visible = () => [...actors.keys()].filter(id => actors.get(id).body.visible);
  expect(withCameraActors(actors, main, effects, "main", null, visible)).toEqual(["pip", "south"]);
  expect(withCameraActors(actors, pip, effects, "pip", "main", visible)).toEqual(["main", "east"]);
  expect(() => withCameraActors(actors, pip, effects, "pip", "main", () => { throw Error("render"); })).toThrow();
  expect(visible()).toEqual(["pip", "east", "south"]);
  effects.update(round, 10);
  expect(withCameraActors(actors, main, effects, "main", null, visible)).toEqual(visible());
  effects.dispose();
});

test("stationary labels retest smoke without repeating static wall rays", () => {
  const camera = new THREE.PerspectiveCamera();
  const actor = { body: new THREE.Group() };
  actor.body.position.z = -10;
  const wall = new THREE.Mesh();
  wall.raycast = vi.fn();
  const smoke = new THREE.Group(), smokes = [];
  const hidden = labelOcclusion(camera, { walls: [wall] }, 0.7, smokes);
  expect(hidden(actor, 1, true)).toBe(false);
  smoke.position.set(0, 0.35, -5);
  smoke.userData.radius = 0.01;
  smokes.push(smoke);
  expect(hidden(actor, 1.01, true)).toBe(false);
  smoke.userData.radius = 2;
  expect(hidden(actor, 1.02, true)).toBe(true);
  smoke.position.x = 3;
  expect(hidden(actor, 1.03, true)).toBe(false);
  smoke.position.x = 0;
  expect(hidden(actor, 8, false)).toBe(true);
  smokes.pop();
  expect(hidden(actor, 9, false)).toBe(false);
  expect(wall.raycast).toHaveBeenCalledTimes(2);
});

function viewerMap() {
  const scene = new THREE.Scene();
  const renderer = { shadowMap: {}, capabilities: { getMaxAnisotropy: () => 1 } };
  const map = createMap({
    scene, renderer, sun: new THREE.DirectionalLight(), full: {}, EYE: 0.7,
    W: (x, y, z) => new THREE.Vector3(x, z, y), $: () => ({}), cutaway: m => m,
    light() {}, enableAO() {}, invalidate() {},
  });
  return { map, scene, renderer };
}

const meta = { mesh: { triangles: 1 }, minimap: { xa: 0, ya: 0, xm: 1, ym: 1 }, floors: [], callouts: [] };

test("monochrome geometry is a solid camera blocker and a pickable floor", async () => {
  const { map, scene } = viewerMap();
  coachFetch.mockResolvedValueOnce(Response.json(meta))
    .mockResolvedValueOnce(new Response(new Float32Array([0,0,0, 100,0,0, 0,100,0])));
  await map.load({ map: "test" });
  expect(map.solid).toBe(true);
  expect(map.walls).toEqual([scene.children[0].children[0]]);
  const ray = new THREE.Raycaster(new THREE.Vector3(0.1, 1, 0.1), new THREE.Vector3(0, -1, 0));
  expect(ray.intersectObjects(map.walls, false)[0].distance).toBe(1);
  map.dispose();
  expect(map.walls).toHaveLength(0);
});

test("detailed maps select PCF shadows directly", async () => {
  const { map, renderer } = viewerMap();
  coachFetch.mockResolvedValueOnce(Response.json({ ...meta, scene: true }))
    .mockResolvedValueOnce(Response.json({ materials: [], groups: [], textures: [] }))
    .mockImplementation(async () => new Response());
  await map.load({ map: "test" });
  await map.details;
  expect(renderer.shadowMap.type).toBe(THREE.PCFShadowMap);
  map.dispose();
});
