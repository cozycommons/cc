import { createGroundProbe } from "./replay-ground.js";
import { ORDER } from "./replay-layers.js";
import { gaitTrack } from "./source-replay.js";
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
  const gunTwin = gun.parent.children.find(o => o !== gun && o.isMesh);
  expect(gunTwin).toBeTruthy();
  expect(gunTwin.visible).toBe(false);
  actor.setXray(true);
  pose();
  expect(gunTwin.visible).toBe(true);
  await vi.waitFor(() => expect(models.pending()).toBe(0));
  pose();
  expect(gun.visible).toBe(false);
  expect(gunTwin.visible).toBe(false);
  expect(gun.parent.children).toHaveLength(3);
  actor.setWeapon("glock");
  pose();
  await vi.waitFor(() => expect(models.pending()).toBe(0));
  pose();
  expect(gun.visible).toBe(true);
  expect(gunTwin.visible).toBe(true);
  expect(gunTwin.geometry).toBe(gun.geometry);
  expect(gun.parent.children).toEqual([gun, gunTwin]);
  actor.setWeapon("unknown");
  pose();
  expect(gun.visible).toBe(true);
  expect(gunTwin.visible).toBe(true);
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

function procedural(ground) {
  const lit = [], hidden = [];
  const actor = soldier(new THREE.Scene(), 0x3b8ce0, 0.7112, 0.9144, false, {
    ground, eyeDrop: 0.4572,
    trackMesh(mesh, pass) { (pass === "actors" ? lit : hidden).push(mesh); },
  });
  const part = name => actor.body.getObjectByName(name);
  const phase = gaitTrack("p", [[0, 0, 0], [1, 1, 0], [1.3, 2.5, 0], [2, 2.8, 0]]);
  function pose({ pitch = 0, t = 1, speed = 0, duck = 0, blind = 0, shotAge } = {}) {
    actor.pose(0, pitch, speed, t, duck, 0, blind, phase, shotAge);
    actor.body.updateMatrixWorld();
  }
  return { actor, pose, lit, hidden, part };
}

test("the visor and armored shoulders track aim within the draw budget and with matching stencil twins", () => {
  const { actor, pose, lit, hidden, part } = procedural();
  const head = part("Head pivot"), shoulders = part("Shoulders");
  expect(lit).toHaveLength(6);
  expect(lit.length + hidden.length).toBeLessThanOrEqual(7 + 6 + 1);
  expect(hidden).toHaveLength(lit.length - 1);
  expect(hidden.every(m => !m.visible)).toBe(true);
  actor.setXray(true);
  pose({ pitch: 30 });
  expect(head.rotation.z).toBeCloseTo(Math.PI / 6);
  expect(shoulders.rotation.z).toBeCloseTo(Math.PI / 6);
  expect(part("Torso").rotation.z).toBeCloseTo(0);
  expect(head.children).toHaveLength(2);
  for (const twin of hidden) {
    const mesh = lit.find(m => m.geometry === twin.geometry);
    expect(mesh.renderOrder).toBe(ORDER.actor);
    if (mesh.isInstancedMesh) {
      expect(twin.instanceMatrix).toBe(mesh.instanceMatrix);
      expect(twin.count).toBe(2);
    }
    expect(twin.renderOrder).toBeLessThan(mesh.renderOrder);
    expect(twin.visible).toBe(true);
    expect(twin.matrixWorld.elements).toEqual(mesh.matrixWorld.elements);
    expect(twin.material).toMatchObject({
      depthTest: true, depthWrite: false, depthFunc: THREE.GreaterDepth, transparent: false,
      stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilZPass: THREE.IncrementStencilOp,
    });
  }
  const fill = lit[0].material.emissive.clone();
  expect(fill.r).toBeGreaterThan(0);
  expect(lit.at(-1).material.emissive.r).toBeGreaterThan(0);
  pose({ pitch: 90, shotAge: 0, blind: 1 });
  expect(head.rotation.z).toBeCloseTo(0.87);
  expect(shoulders.rotation.z).toBeGreaterThan(Math.PI / 2);
  expect(lit[0].material.emissive.r).toBeGreaterThan(fill.r);
  pose({ pitch: -90 });
  expect(head.rotation.z).toBeCloseTo(-1.05);
  expect(shoulders.rotation.z).toBeCloseTo(-Math.PI / 2);
  expect(lit[0].material.emissive).toEqual(fill);
  actor.setXray(false);
  expect(hidden.every(m => !m.visible)).toBe(true);
  actor.dispose();
});

test("seeking to the same moving pose from either direction gives identical matrices across speed changes", () => {
  const { actor, pose, lit } = procedural();
  const matrices = () => lit.map(mesh => [
    mesh.matrixWorld.toArray(), mesh.instanceMatrix?.array.slice(),
  ]);
  const target = { t: 1.2, speed: 4.5, pitch: 21, duck: 0.3 };
  pose(target);
  const direct = matrices();
  for (let i = 0; i < 120; i++) pose({ t: i / 100, speed: i / 24 });
  pose(target);
  expect(matrices()).toEqual(direct);
  pose({ ...target, t: 1.28 });
  expect(matrices()).not.toEqual(direct);
  pose(target);
  expect(matrices()).toEqual(direct);
  const metres = gaitTrack("p", [[0, 0, 0], [1, 3, 4]]);
  const cm = gaitTrack("p", [[0, 0, 0], [1, 300, 400]], 100);
  expect(cm(0.5)).toBe(metres(0.5));
  actor.dispose();
});

test("crouch follows the recorded eye exactly while lowering hips and bending both knees over planted boots", () => {
  const { actor, pose, part } = procedural();
  const torso = part("Torso"), head = part("Head pivot");
  const position = new THREE.Vector3();
  let lastHip = Infinity, lastKnee = 0;
  for (const duck of [0, 0.5, 1]) {
    actor.body.position.y = 0.9144 - duck * 0.4572;
    pose({ duck, pitch: 25 });
    expect(head.getWorldPosition(position).y).toBeCloseTo(1.6256 - duck * 0.4572, 8);
    expect(torso.getWorldPosition(position).y).toBeLessThan(lastHip);
    lastHip = position.y;
    const shins = part("Shins");
    const thigh = new THREE.Matrix4(), shin = new THREE.Matrix4();
    part("Thighs").getMatrixAt(0, thigh);
    shins.getMatrixAt(0, shin);
    const knee = new THREE.Euler().setFromRotationMatrix(thigh.invert().multiply(shin)).z;
    expect(knee).toBeLessThan(lastKnee);
    lastKnee = knee;
    for (let i = 0; i < shins.count; i++) {
      shins.getMatrixAt(i, shin);
      const boot = new THREE.Box3().setFromBufferAttribute(
        shins.geometry.attributes.position.clone().applyMatrix4(shin.premultiply(shins.matrixWorld)));
      expect(boot.min.y).toBeCloseTo(0, 5);
    }
    expect(actor.shadow.getWorldPosition(position).y).toBeCloseTo(0.012);
  }
  expect(torso.position.x).toBeLessThan(-0.1);
  const shins = part("Shins"), shin = new THREE.Matrix4();
  for (const duck of [0, 0.25, 1]) {
    actor.body.position.y = 0.9144 - duck * 0.4572;
    for (let t = 0; t < 1; t += 0.05) {
      pose({ duck, t, speed: 5.4 });
      for (let i = 0; i < shins.count; i++) {
        shins.getMatrixAt(i, shin);
        const boot = new THREE.Box3().setFromBufferAttribute(
          shins.geometry.attributes.position.clone().applyMatrix4(shin.premultiply(shins.matrixWorld)));
        expect(boot.min.y).toBeGreaterThan(-1e-5);
      }
    }
  }
  actor.dispose();
});

test("ground probes follow transformed ramps, instanced stairs, map changes and flat fallback without idle rays", () => {
  const ground = createGroundProbe();
  const ramp = new THREE.Mesh(new THREE.PlaneGeometry(3, 3).rotateX(-Math.PI / 2));
  ramp.rotation.z = Math.atan(0.5);
  ramp.scale.set(1.5, 1, 1);
  const steps = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 0.2, 1), new THREE.MeshBasicMaterial(), 2);
  steps.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, 0));
  steps.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1, 0.18, 0));
  steps.position.x = 4;
  ground.indexWalls([ramp]);
  const sample = vi.spyOn(ground, "sample");
  const { actor, pose } = procedural(ground);
  const { body, shadow } = actor;
  const up = new THREE.Vector3(0, 1, 0);
  const height = () => shadow.getWorldPosition(new THREE.Vector3()).y;
  body.position.set(0.2, 0.9144, 0);
  pose();
  expect(height()).toBeCloseTo(0.112);
  expect(up.clone().applyQuaternion(shadow.quaternion).distanceTo(new THREE.Vector3(-0.5, 1, 0).normalize())).toBeLessThan(1e-6);
  for (let i = 0; i < 20; i++) pose({ t: i, pitch: i });
  body.position.x += 0.02;
  pose();
  expect(height()).toBeCloseTo(0.122);
  expect(sample).toHaveBeenCalledOnce();
  body.position.x = 4;
  pose();
  expect(height()).toBeCloseTo(0.012);
  ground.indexWalls([ramp, steps]);
  pose();
  expect(height()).toBeCloseTo(0.112);
  expect(up.clone().applyQuaternion(shadow.quaternion)).toEqual(up);
  body.position.set(5, 1.05, 0);
  pose();
  expect(height()).toBeCloseTo(0.292);
  body.position.y += 1;
  pose();
  expect(height()).toBeCloseTo(body.position.y - 0.9144 + 0.012);
  expect(sample).toHaveBeenCalledTimes(5);
  actor.dispose();
  ground.clear();
});
