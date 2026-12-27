import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as THREE from "three";
import { coachFetch } from "./coachBridge.js";
import { csgoModels } from "./csgo-models.js";
import { soldier, gunOverlay } from "./replay-models.js";

const parse = vi.hoisted(() => vi.fn());
vi.mock("./coachBridge.js", () => ({ coachFetch: vi.fn() }));
vi.mock("three/addons/loaders/GLTFLoader.js", () => ({
  GLTFLoader: class { parseAsync = parse; },
}));

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    createRadialGradient: () => ({ addColorStop() {} }), fillRect() {},
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function setupActor(models) {
  const meshes = [];
  const actor = soldier(new THREE.Scene(), 0xffffff, 0.7, 0.9, false, {
    models, team: "CT", weapon: "ak47",
    trackMesh(mesh, pass) { if (pass === "actors") meshes.push(mesh); },
  });
  const gun = meshes.at(-1);
  const pose = () => actor.pose(0, 0, 0, 1, 0, 0, 0, () => 0);
  return { actor, gun, pose };
}

const round = { shots: [], kills: [], states: { a: [[0, "ak47"]] } };

test.each([null, { version: 1 }, { version: 1, players: { CT: "missing.glb" } }])(
  "a missing manifest, entry or player file keeps an armed procedural actor (%j)", async manifest => {
    coachFetch.mockResolvedValueOnce(manifest ? Response.json(manifest) : new Response(null, { status: 404 }))
      .mockImplementation(async () => new Response(null, { status: 404 }));
    const models = csgoModels(vi.fn());
    await models.preload(round);
    await vi.waitFor(() => expect(models.pending()).toBe(0));
    const { actor, gun, pose } = setupActor(models);
    pose();
    const rifle = gun.geometry;
    expect(rifle.attributes.position.count).toBeGreaterThan(0);
    const shown = [];
    actor.body.traverseVisible(o => shown.push(o));
    expect(shown).toContain(gun);
    actor.setWeapon("glock");
    pose();
    expect(gun.geometry).not.toBe(rifle);
    actor.dispose();
    models.dispose();
  },
);

function playerModel() {
  const root = new THREE.Group();
  const bones = [];
  function bone(name, parent = root) {
    const b = new THREE.Bone();
    b.name = name;
    b.position.set(1, 1, 0);
    parent.add(b);
    bones.push(b);
    return b;
  }
  for (const name of ["pelvis", "spine_1", "spine_2", "head_0"]) bone(name);
  for (const side of ["L", "R"]) {
    let parent = root;
    for (const name of ["clavicle", "arm_upper", "arm_lower", "hand", "weapon_hand"]) {
      parent = bone(name + "_" + side, parent);
    }
    parent = root;
    for (const name of ["leg_upper", "leg_lower", "ankle"]) parent = bone(name + "_" + side, parent);
  }
  const skin = new THREE.SkinnedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  root.add(skin);
  skin.bind(new THREE.Skeleton(bones));
  return root;
}

test("a skeletal player switches between a fallback, a loaded world gun and a failed GLB", async () => {
  const weapon = new THREE.Group(), part = new THREE.Mesh();
  weapon.add(part);
  const model = playerModel();
  coachFetch.mockResolvedValueOnce(Response.json({
    version: 1, players: { CT: "player.glb" },
    weapons: { ak47: { world: "ak.glb" }, glock: { world: "broken.glb" } },
  })).mockImplementation(async path => new Response(path));
  parse.mockImplementation(async bytes => {
    const path = new TextDecoder().decode(bytes);
    if (path.endsWith("broken.glb")) throw Error("bad glb");
    return { scene: path.endsWith("ak.glb") ? weapon : model };
  });
  const models = csgoModels(vi.fn());
  await models.preload({ ...round, states: {} });
  await vi.waitFor(() => expect(models.pending()).toBe(0));
  const { actor, gun, pose } = setupActor(models);
  pose();
  expect(gun.parent.parent.name).toBe("weapon_hand_R");
  expect(gun.visible).toBe(true);
  await vi.waitFor(() => expect(models.pending()).toBe(0));
  pose();
  expect(gun.visible).toBe(false);
  expect(gun.parent.children).toHaveLength(2);
  actor.setWeapon("glock");
  pose();
  await vi.waitFor(() => expect(models.pending()).toBe(0));
  pose();
  expect(gun.visible).toBe(true);
  expect(gun.parent.children).toEqual([gun]);
  actor.setWeapon("unknown");
  pose();
  expect(gun.visible).toBe(true);
  const free = vi.spyOn(part.geometry, "dispose");
  actor.dispose();
  expect(free).not.toHaveBeenCalled();
  models.dispose();
  models.dispose();
  expect(free).toHaveBeenCalledTimes(1);
});

test("the first-person pass detaches a previous view and owns only its procedural resources", () => {
  const scene = new THREE.Group();
  const view = { scene, joints: new Map(), muzzle: [1, 0, 0] };
  const renderer = { render: vi.fn(), clearDepth: vi.fn(), autoClear: true };
  const draw = gunOverlay(renderer, { view: vi.fn().mockReturnValueOnce(view).mockReturnValue(null) });
  draw(1.5, "ak47", 1);
  const rig = scene.parent;
  const flash = rig.children.find(o => o.lobe);
  const free = vi.spyOn(flash.lobe.material.map, "dispose");
  draw(1.5, "glock", 1);
  expect(scene.parent).toBeNull();
  expect(rig.children.find(o => o.isMesh).visible).toBe(true);
  expect(renderer.render).toHaveBeenCalledTimes(2);
  draw.dispose();
  draw.dispose();
  draw(1.5, "glock", 1);
  expect(renderer.render).toHaveBeenCalledTimes(2);
  expect(free).toHaveBeenCalledTimes(1);
});

test("disposing mid-parse aborts requests, frees the late scene and suppresses invalidation", async () => {
  const result = Promise.withResolvers();
  const scene = new THREE.Group();
  const texture = new THREE.Texture();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: texture }));
  scene.add(mesh, mesh.clone());
  const free = vi.spyOn(texture, "dispose");
  coachFetch.mockResolvedValueOnce(Response.json({ version: 1, props: { c4: "late.glb" } }))
    .mockResolvedValueOnce(new Response("late"));
  parse.mockReturnValueOnce(result.promise);
  const invalidate = vi.fn();
  const models = csgoModels(invalidate);
  await models.preload(round);
  await vi.waitFor(() => expect(parse).toHaveBeenCalled());
  invalidate.mockClear();
  models.dispose();
  expect(coachFetch.mock.calls.at(-1)[1].signal.aborted).toBe(true);
  result.resolve({ scene });
  await vi.waitFor(() => expect(free).toHaveBeenCalledTimes(1));
  expect(models.c4()).toBeNull();
  expect(models.pending()).toBe(0);
  expect(invalidate).not.toHaveBeenCalled();
});
