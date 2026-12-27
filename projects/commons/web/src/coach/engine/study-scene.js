import { HYPOTHETICAL, ORDER, RECORDED, WORLD_FX } from "./replay-layers.js";
import { createGroundProbe } from "./replay-ground.js";
import * as THREE from "three";

const APPROACH_SECONDS = 2.5;
const TRACK_GAP = 0.5;
const SHORTER_PEEK_METRES = 0.5;
const EYE_HEIGHT = 0.76;
const TRAIL_HEIGHT = -0.79;

function validPoint(row) {
  return Array.isArray(row) && row.length >= 4 && row.slice(0, 4).every(Number.isFinite);
}

function sample(points, t, out) {
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[hi];
  const mix = b.t === a.t ? 0 : THREE.MathUtils.clamp((t - a.t) / (b.t - a.t), 0, 1);
  return out.copy(a.position).lerp(b.position, mix);
}

function trackAt(rows, t, W) {
  const index = rows.findIndex(row => row[0] >= t);
  if (index < 0) return null;
  const row = rows[index];
  if (row[0] === t) return W(row[1], row[2], row[3]);
  const prev = rows[index - 1];
  if (!prev || row[0] - prev[0] > TRACK_GAP) return null;
  return W(prev[1], prev[2], prev[3]).lerp(W(row[1], row[2], row[3]), (t - prev[0]) / (row[0] - prev[0]));
}

function approach(rows, contact, W) {
  const end = trackAt(rows, contact, W);
  if (!end) return [];
  const points = [{ t: contact, position: end }];
  const start = contact - APPROACH_SECONDS;
  for (let i = rows.length - 1; i >= 0; i--) {
    const [t, x, y, z] = rows[i];
    if (t >= contact) continue;
    if (points.at(-1).t - t > TRACK_GAP) break;
    if (t <= start) {
      points.push({ t: start, position: trackAt(rows, start, W) });
      break;
    }
    points.push({ t, position: W(x, y, z) });
  }
  return points.reverse();
}

function shorterStop(points) {
  let remaining = SHORTER_PEEK_METRES;
  for (let i = points.length - 1; i > 0; i--) {
    const a = points[i].position;
    const b = points[i - 1].position;
    const span = a.distanceTo(b);
    if (span >= remaining) return a.clone().lerp(b, remaining / span);
    remaining -= span;
  }
  return null;
}

function flight(flash, W) {
  if (!flash) return null;
  const rows = (flash.path ?? []).filter(validPoint);
  const pop = validPoint(flash.pop) ? flash.pop : null;
  if (pop) {
    // The recorded explosion position takes precedence at its timestamp.
    while (rows.length && rows.at(-1)[0] >= pop[0]) rows.pop();
  }
  const at = [flash.t, flash.at?.[0], flash.at?.[1], flash.z ?? flash.at?.[2]];
  if (!rows.length && !pop && validPoint(at)) rows.push(at);
  if (pop) rows.push(pop);
  if (!rows.length) return null;
  return {
    points: rows.map(([t, x, y, z]) => ({ t, position: W(x, y, z) })),
    popTime: pop?.[0],
  };
}

function marker(name, geometry, color, options = {}) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, ...WORLD_FX, ...options }));
  mesh.name = name;
  return mesh;
}

function trail(name, points, color, radius, height = 0) {
  const segments = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1].position;
    const b = points[i].position;
    if (!a.equals(b)) segments.push([a, b]);
  }
  if (!segments.length) return null;
  const mesh = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(radius, radius, 1, 8),
    new THREE.MeshBasicMaterial({ color, ...WORLD_FX }),
    segments.length,
  );
  mesh.name = name;
  const yAxis = new THREE.Vector3(0, 1, 0);
  const pose = new THREE.Object3D();
  const direction = new THREE.Vector3();
  segments.forEach(([a, b], i) => {
    direction.subVectors(b, a);
    pose.position.copy(a).lerp(b, 0.5);
    pose.position.y += height;
    pose.scale.y = direction.length() + 0.012;
    pose.quaternion.setFromUnitVectors(yAxis, direction.normalize());
    pose.updateMatrix();
    mesh.setMatrixAt(i, pose.matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
  return mesh;
}

export function createStudyScene({ scene, camera, W, controls, walls, ground = createGroundProbe() }) {
  let overlay = null;
  let prior = null;
  let comparison = null;
  let animate = null;
  const target = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const position = new THREE.Vector3();
  const past = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const arm = new THREE.Vector3();
  const candidate = new THREE.Vector3();
  const cameraRay = new THREE.Ray(target, arm);
  let shoulder = null, lastTime = -Infinity;

  function clear() {
    if (overlay) {
      overlay.removeFromParent();
      for (const item of overlay.children) {
        item.dispose?.();
        item.geometry.dispose();
        item.material.dispose();
      }
    }
    overlay = null;
    prior = null;
    comparison = null;
    animate = null;
    shoulder = null;
  }

  function add(item) {
    if (item) {
      item.renderOrder = item.isInstancedMesh || item.isLine ? ORDER.path : ORDER.guide;
      overlay.add(item);
    }
    return item;
  }

  function cameraReach(back, side, height) {
    arm.copy(forward).multiplyScalar(-back);
    arm.x += forward.z * side;
    arm.z -= forward.x * side;
    arm.y = height;
    let reach = arm.length();
    arm.divideScalar(reach);
    reach = Math.max(0.025, ground.rayDistance(cameraRay, reach + 0.18) - 0.18);
    candidate.copy(target).addScaledVector(arm, reach);
    return reach;
  }

  function placeCamera(back, side, height) {
    if (walls) ground.indexWalls(walls());
    let reach = cameraReach(back, side, height);
    camera.position.copy(candidate);
    let next = "default";
    // Hold the current shoulder down to 1.2 m. Reclaim a preferred one at 1.4 m.
    if (reach < threshold("default")) {
      const other = cameraReach(back, -side, height);
      if (other >= threshold("other") || other > reach + bias("default", "other")) {
        camera.position.copy(candidate);
        reach = other;
        next = "other";
      }
      if (reach < threshold(next) && cameraReach(-back, side, height) > reach + bias(next, "front")) {
        camera.position.copy(candidate);
        next = "front";
      }
    }
    shoulder = next;
    camera.up.set(0, 1, 0);
    camera.lookAt(target);
    camera.updateMatrixWorld();
    controls?.target.copy(target);
  }

  function threshold(side) {
    return shoulder == null ? 1.3 : shoulder === side ? 1.2 : 1.4;
  }

  function bias(current, alternative) {
    return shoulder === current ? 0.1 : shoulder === alternative ? -0.1 : 0;
  }

  function face(a, b) {
    forward.subVectors(b, a);
    forward.y = 0;
    if (forward.lengthSq() < 0.01) forward.set(0, 0, 1);
    else forward.normalize();
  }

  function movement(round, me, enemy, contact, alternative) {
    if (!Number.isFinite(contact)) return null;
    const points = approach(round.tracks?.[me] ?? [], contact, W);
    if (!points.length) return null;
    const end = points.at(-1).position;
    const opponent = trackAt(round.tracks?.[enemy] ?? [], contact, W);
    add(trail("Recorded approach", points, RECORDED, 0.04, TRAIL_HEIGHT));
    const contactRing = add(marker("Recorded contact", new THREE.RingGeometry(0.19, 0.23, 24), RECORDED,
      { side: THREE.DoubleSide }));
    contactRing.rotation.x = -Math.PI / 2;
    contactRing.position.copy(end).y += TRAIL_HEIGHT;

    const stop = alternative ? shorterStop(points) : null;
    if (stop) {
      const ghost = add(marker("Hypothetical shorter peek", new THREE.CapsuleGeometry(0.23, 1.29, 5, 12),
        HYPOTHETICAL, { wireframe: true, opacity: 0.55 }));
      ghost.position.copy(stop);
      const stopRing = add(marker("Hypothetical stop", new THREE.RingGeometry(0.16, 0.21, 24), HYPOTHETICAL,
        { side: THREE.DoubleSide }));
      stopRing.rotation.x = -Math.PI / 2;
      stopRing.position.copy(stop).y += TRAIL_HEIGHT;
      if (opponent) {
        const eye = new THREE.Vector3(0, EYE_HEIGHT, 0);
        comparison = { end, stop, opponent, eye };
        const line = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([stop.clone().add(eye), opponent.clone().add(eye)]),
          new THREE.LineDashedMaterial({ color: HYPOTHETICAL, ...WORLD_FX, dashSize: 0.23, gapSize: 0.15 }),
        );
        line.name = "Hypothetical sightline at contact";
        line.computeLineDistances();
        add(line);
      }
    }

    return t => {
      const time = THREE.MathUtils.clamp(t, points[0].t, contact);
      sample(points, time, position);
      sample(points, time - 0.3, past);
      sample(points, time + 0.45, ahead);
      face(past, ahead.distanceToSquared(past) >= 0.01 ? ahead : (opponent ?? end));
      // Aim at the runner's upper body, keeping the lens mostly level with
      // the route. An offset ahead of the runner can end up inside the corner
      // they are about to turn and give the camera a blocked starting point.
      target.copy(position);
      target.y += 0.55;
      placeCamera(2.85, 1.0, 0.85);
    };
  }

  function flashTrace(flash, color, name) {
    const data = flight(flash, W);
    if (!data) return null;
    const { points, popTime } = data;
    add(trail(name + " flight", points, color, 0.035));
    const orb = add(marker(name + " projectile", new THREE.SphereGeometry(0.13, 12, 8), color));
    const burst = popTime == null ? null : add(marker(name + " pop",
      new THREE.SphereGeometry(0.28, 16, 12), color,
      { opacity: 0.8 }));
    if (burst) burst.position.copy(points.at(-1).position);
    return {
      ...data,
      update(t) {
        orb.visible = t >= points[0].t && (burst ? t < popTime : points.length === 1 || t <= points.at(-1).t);
        if (orb.visible) sample(points, t, orb.position);
        if (burst) {
          burst.visible = t >= popTime;
          const pulse = THREE.MathUtils.clamp((t - popTime) / 0.4, 0, 1);
          burst.scale.setScalar(1 + 3 * Math.sin(pulse * Math.PI));
          burst.material.opacity = 0.8 - 0.45 * pulse;
        }
      },
    };
  }

  function utility(flash, preview, alternative) {
    const observed = flashTrace(flash, RECORDED, "Recorded flash");
    const simulated = flashTrace(preview, HYPOTHETICAL, "Simulated flash");
    const focus = (alternative && simulated) || observed || simulated;
    if (!focus) return null;
    const { points } = focus;
    const origin = points[0].position;
    const next = points.find(point => point.position.distanceToSquared(origin) > 0.25);
    const heading = next?.position ?? points.at(-1).position;
    return t => {
      observed?.update(t);
      simulated?.update(t);
      sample(points, t, target);
      face(origin, heading);
      placeCamera(2.55, 1.25, 0.65);
    };
  }

  // Both flights use round seconds and world centimetres, including simulated previews.
  // The viewer owns the normal camera pose and restores it when leaving study.
  function update({ round, mode, t, me, enemy, contact, flash, alternative, preview }) {
    if (!round || (mode !== "movement" && mode !== "utility")) {
      clear();
      return;
    }
    const selection = mode === "movement" ? [round, mode, me, enemy, contact, alternative] :
      [round, mode, flash, preview, alternative];
    if (!prior || selection.some((value, i) => !Object.is(value, prior[i]))) {
      clear();
      prior = selection;
      overlay = new THREE.Group();
      overlay.name = "Fight study";
      animate = mode === "movement" ? movement(round, me, enemy, contact, alternative) :
        utility(flash, preview, alternative);
      if (animate) scene.add(overlay);
    }
    if (Number.isFinite(t)) {
      if (t < lastTime || t - lastTime > TRACK_GAP) shoulder = null;
      lastTime = t;
      animate?.(t);
    }
  }

  return { update, clear, get tracking() { return !!animate; }, get comparison() { return comparison; } };
}
