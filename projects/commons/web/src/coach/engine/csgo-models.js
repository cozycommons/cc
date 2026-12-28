import { ORDER } from "./replay-layers.js";
import { disposeObjects } from "./replay-resources.js";
import * as THREE from "three";
import { coachFetch } from "./coachBridge.js";
import { roundWeapons } from "./source-replay.js";

const BASE = "/api/csgo-models/";
const UNIT = 0.0254, RAD = Math.PI / 180;
const V = THREE.Vector3, Q = THREE.Quaternion;
const X = new V(1, 0, 0), Y = new V(0, 1, 0);

// The render loop reads only finished loads. A seek or round change while a
// request is in flight can never install the old weapon on a different actor.
export function csgoModels(invalidate) {
  const cache = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  function finish() {
    --pending;
    if (!signal.aborted) invalidate();
  }
  let manifest, loader, cloneSkeleton, pending = 1, failures = 0;

  function load(path) {
    if (signal.aborted || !path || !loader) return null;
    if (cache.has(path)) return cache.get(path);
    cache.set(path, null);
    ++pending;
    coachFetch(BASE + path, { signal }).then(async res => {
      if (!res.ok) throw new Error("Model HTTP " + res.status);
      const bytes = await res.arrayBuffer();
      if (signal.aborted) return;
      const { scene } = await loader.parseAsync(bytes, "");
      if (signal.aborted) disposeObjects([scene]);
      else cache.set(path, scene);
    }).catch(err => {
      if (signal.aborted) return;
      ++failures;
      console.error("Replay model unavailable", path, err);
    }).finally(finish);
    return null;
  }

  function weapon(name) {
    return manifest?.weapons?.[name?.toLowerCase().replace(/^weapon_/, "")];
  }

  function view(name, team) {
    const item = weapon(name);
    const scene = load(item?.view);
    const arms = load(manifest?.arms?.[team]);
    if (!scene || !arms || !Array.isArray(item.muzzle)) return null;
    if (!item.scene) {
      item.scene = scene;
      item.joints = new Map();
      scene.traverse(o => {
        if (o.isBone) item.joints.set(o.name, o);
        if (o.isMesh) o.frustumCulled = false;
      });
    }
    item.arms = arms;
    return item;
  }

  const ready = Promise.all([
    import("three/addons/loaders/GLTFLoader.js"),
    import("three/addons/utils/SkeletonUtils.js"),
    coachFetch(BASE + "manifest.json", { signal }),
  ]).then(async ([gltfMod, skelMod, res]) => {
    if (signal.aborted) return;
    loader = new gltfMod.GLTFLoader();
    cloneSkeleton = skelMod.clone;
    if (!res.ok) throw new Error("Manifest HTTP " + res.status);
    const data = await res.json();
    if (signal.aborted) return;
    if (data.version !== 1) throw new Error("Unsupported replay model version");
    manifest = data;
    for (const path of Object.values(data.players || {})) load(path);
    for (const path of Object.values(data.arms || {})) load(path);
    if (data.props?.c4) load(data.props.c4);
  }).catch(err => {
    if (signal.aborted) return;
    ++failures;
    console.error("Replay models unavailable", err);
  }).finally(finish);

  return {
    view,
    ready: () => !signal.aborted && !pending && !failures,
    pending: () => signal.aborted ? 0 : pending,
    dispose() {
      if (signal.aborted) return;
      controller.abort();
      disposeObjects(cache.values());
      cache.clear();
      manifest = null;
    },
    async preload(round) {
      await ready;
      if (signal.aborted) return;
      for (const name of roundWeapons(round)) {
        const item = weapon(name);
        load(item?.view);
        load(item?.world);
      }
    },
    c4: () => load(manifest?.props?.c4),
    player(team, xray, track, fallback) {
      const model = load(manifest?.players?.[team]);
      if (!model || !cloneSkeleton) return null;
      return createPlayer(cloneSkeleton(model), xray, track, fallback, name => {
        const item = weapon(name);
        return { kind: item?.kind, scene: load(item?.world) };
      });
    },
  };
}

// A single first-person pass owns both shared skins. Point the weighted
// joints at the weapon's bones, retaining the glove mesh's inverse binds.
// Local rotations alone would break rigs with parentless forearms.
export function mergeArms(view) {
  const arms = view?.arms;
  if (!arms || !view.joints?.size) return null;
  const meshes = [];
  arms.traverse(o => { if (o.isSkinnedMesh) meshes.push(o); });
  if (!meshes.length) return null;
  const skeleton = meshes[0].skeleton;
  const joints = skeleton.bones.map(b => view.joints.get(b.name));
  for (const mesh of meshes) {
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    for (let i = 0; i < skinIndex.array.length; ++i) {
      if (skinWeight.array[i] && !joints[skinIndex.array[i]]) return null;
    }
  }
  joints.forEach((bone, i) => { if (bone) skeleton.bones[i] = bone; });
  for (const mesh of meshes) {
    mesh.skeleton = skeleton;
    mesh.frustumCulled = false;
  }
  return arms;
}

// Solve in the common bind frame (+X forward, in Source units), then convert
// each rotation back through its parent's rest axes. The two shoulders and
// wrists have different local axes, even though the limb lengths match.
function limb(upper, lower, end, pole) {
  const pos = bone => bone.getWorldPosition(new V()).divideScalar(UNIT);
  const rot = bone => bone.getWorldQuaternion(new Q());
  const base = pos(upper), first = pos(lower).sub(base), second = pos(end).sub(pos(lower));
  const a = first.length(), b = second.length();
  first.normalize();
  second.normalize();
  const parentInv = rot(upper.parent).invert(), upperRest = rot(upper), lowerRest = rot(lower);
  const endRest = rot(end);
  const axis = new V(), joint = new V(), delta = new V();
  const q1 = new Q(), q2 = new Q();
  return (target, orientation = endRest) => {
    axis.subVectors(target, base);
    const d = THREE.MathUtils.clamp(axis.length(), Math.abs(a - b) + 0.01, a + b - 0.01);
    axis.normalize();
    const along = (a * a + d * d - b * b) / (2 * d);
    joint.copy(pole).addScaledVector(axis, -pole.dot(axis)).normalize()
      .multiplyScalar(Math.sqrt(Math.max(0, a * a - along * along))).addScaledVector(axis, along);
    delta.copy(axis).multiplyScalar(d).sub(joint).normalize();
    q1.setFromUnitVectors(first, joint.normalize()).multiply(upperRest);
    q2.setFromUnitVectors(second, delta).multiply(lowerRest);
    upper.quaternion.multiplyQuaternions(parentInv, q1);
    lower.quaternion.multiplyQuaternions(q1.invert(), q2);
    end.quaternion.multiplyQuaternions(q2.invert(), orientation);
  };
}

function createPlayer(model, xray, track, fallback, world) {
  const root = new THREE.Group(), body = new THREE.Group();
  const bones = {}, meshes = [], twins = [];
  root.add(body);
  body.add(model);
  model.updateMatrixWorld(true);
  model.traverse(o => {
    if (o.isBone) bones[o.name] = o;
    if (o.isSkinnedMesh) meshes.push(o);
  });

  // GLTFLoader splits a multi-material skin into primitives. They all use
  // the same joints and bind matrices, so one bone texture serves both passes.
  const skeleton = meshes[0].skeleton;
  for (const m of meshes) {
    m.skeleton = skeleton;
    m.material = m.material.clone();
    m.renderOrder = ORDER.actor;
    track(m, "actors");
    const twin = m.clone(false);
    twin.skeleton = skeleton;
    twin.material = xray;
    twin.renderOrder = ORDER.xray;
    // Cover standing and crouching in model units. A per-material bind
    // sphere would cull the head or feet as they move outside the rest pose.
    twin.boundingSphere = m.boundingSphere = new THREE.Sphere(new V(0, 34, 0), 48);
    track(twin, "xray");
    m.parent.add(twin);
    twins.push(twin);
  }

  const grip = new THREE.Group();
  // The converter exports rigid props in metres relative to weapon_hand_R.
  grip.rotation.x = Math.PI / 2;
  bones.weapon_hand_R.add(grip);
  fallback.position.set(0, 0, 0);
  const fallbackTwin = new THREE.Mesh(fallback.geometry, xray);
  fallbackTwin.renderOrder = ORDER.xray;
  track(fallbackTwin, "xray");
  grip.add(fallback, fallbackTwin);
  const arms = [], legs = [];
  for (const side of [-1, 1]) {
    const suffix = side === 1 ? "R" : "L";
    const joint = name => bones[name + "_" + suffix];
    const clavicle = joint("clavicle");
    const parent = clavicle.parent.getWorldQuaternion(new Q());
    const sweep = new Q().setFromAxisAngle(Y, side * 0.47);
    clavicle.quaternion.premultiply(parent.clone().invert().multiply(sweep).multiply(parent));
    const arm = limb(joint("arm_upper"), joint("arm_lower"), joint("hand"), new V(0, -1, side * 0.48));
    const hand = joint("weapon_hand");
    const orientation = side > 0
      ? new Q().setFromAxisAngle(X, -Math.PI / 2).multiply(hand.quaternion.clone().invert())
      : new Q().setFromAxisAngle(X, -0.8);
    const wristOffset = hand.position.clone().applyQuaternion(orientation);
    const target = new V(), lowered = new V(3, 40, side * 12);
    arms.push((kind, fall) => {
      const single = kind === "grenade" || kind === "knife";
      const compact = kind === "pistol" || single;
      if (side > 0) target.set(compact ? 17 : 12.8, 58.7, 4.2);
      else if (single) target.set(10, 50, -7);
      else target.set(compact ? 16 : 21, 60, compact ? 1 : 1.8);
      arm(target.sub(wristOffset).lerp(lowered, fall), orientation);
    });
    for (const digit of ["index", "middle", "ring", "pinky"]) {
      for (const i of [0, 1, 2]) joint("finger_" + digit + "_" + i)?.rotateZ(i ? 0.64 : 0.33);
    }
    const leg = limb(joint("leg_upper"), joint("leg_lower"), joint("ankle"), new V(1, 0, side * 0.35));
    const ankle = new V();
    legs.push((swing, lift, drop, back, duck) => {
      leg(ankle.set(-2 - side * (4 - duck) + swing * side + back,
        4.5 + drop + Math.max(0, side * lift), side * (6.7 + 1.8 * duck)));
    });
  }
  // Bind-pose eyes are 72.8 units high. Match the 64-unit camera with
  // a slight knee bend, leaving enough travel to crouch to 46 units.
  const scale = 0.94;
  body.scale.setScalar(scale);
  grip.scale.setScalar(1 / (UNIT * scale));
  const pelvis = bones.pelvis.position.clone();
  const bends = ["spine_1", "spine_2", "head_0"].map(key => {
    const bone = bones[key], rest = bone.quaternion.clone();
    return angle => {
      bone.quaternion.copy(rest);
      bone.rotateZ(angle);
    };
  });
  let current, held, kind, lastFall;
  const heldTwins = [];
  return {
    root,
    pose(name, yaw, pitch, speed, phase, duck, fall, blind, showXray, hip) {
      if (name !== current || !held) {
        const item = world(name);
        if (name !== current) {
          held?.removeFromParent();
          held = null;
          heldTwins.length = 0;
          current = name;
        }
        if (kind !== item.kind) {
          kind = item.kind;
          lastFall = undefined;
        }
        fallback.visible = !item.scene;
        if (item.scene) {
          held = item.scene.clone();
          const parts = [];
          held.traverse(o => {
            if (!o.isMesh) return;
            o.renderOrder = ORDER.actor;
            track(o, "actors");
            parts.push(o);
          });
          for (const part of parts) {
            const twin = part.clone(false);
            twin.material = xray;
            twin.renderOrder = ORDER.xray;
            track(twin, "xray");
            heldTwins.push(twin);
            part.parent.add(twin);
          }
          grip.add(held);
        }
      }
      if (fall !== lastFall) {
        for (const arm of arms) arm(kind, fall);
        grip.visible = fall < 0.1;
        lastFall = fall;
      }
      for (const m of twins) m.visible = showXray;
      for (const m of heldTwins) m.visible = showXray;
      if (fallbackTwin.geometry !== fallback.geometry) fallbackTwin.geometry = fallback.geometry;
      fallbackTwin.visible = fallback.visible && showXray;
      for (const m of meshes) m.material.emissive.setRGB(blind * 0.85, blind * 0.85, blind * 0.78);
      const crouch = duck * (1 - fall);
      const moving = Math.min(1, speed / 4.5) * (1 - fall) * (1 - 0.65 * crouch);
      const drop = 72.8 - (64 - 18 * crouch) / scale + 0.65 * moving * Math.cos(2 * phase);
      const back = crouch * 3;
      bones.pelvis.position.copy(pelvis);
      bones.pelvis.position.y -= drop;
      bones.pelvis.position.z -= back;
      for (const leg of legs) leg(9 * moving * Math.sin(phase), 5 * moving * Math.cos(phase), drop, back, crouch);
      const aim = THREE.MathUtils.clamp(pitch * RAD, -1.25, 1.25) * (1 - fall);
      bends[0](0.19 + crouch * 0.16 - aim * 0.45);
      bends[1](-0.19 - crouch * 0.16 - aim * 0.55);
      bends[2](-0.045 - 0.14 * aim);
      root.rotation.y = -yaw * RAD;
      root.position.y = -hip + duck * 18 * UNIT;
      body.rotation.z = fall * Math.PI / 2;
      body.position.y = 0.24 * fall;
    },
    dispose() {
      skeleton.dispose();
      for (const m of meshes) m.material.dispose();
    },
  };
}
