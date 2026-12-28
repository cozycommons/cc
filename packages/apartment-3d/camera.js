import { clipWall } from './architecture.js';
import { Box3, MathUtils, Vector3 } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const overview = new Vector3(0.35, 1.15, 1).normalize();
const top = new Vector3(0, 1, 0.001).normalize();

function facingDistance(camera, face, position = face) {
  const { normal, roomSides } = face;
  const direction = Number(Boolean(roomSides[0])) - Number(Boolean(roomSides[1]));
  return direction * ((camera.x - position.x) * normal.x + (camera.z - position.z) * normal.z);
}

export function cutawayHeight(group, camera, target, mode) {
  const { roomSides, height, cornerFaces } = group.userData;
  if (mode === 'full' || Boolean(roomSides[0]) === Boolean(roomSides[1])) return height;
  const distance = camera.distanceTo(target);
  if (!distance) return height;
  let dot = facingDistance(camera, group.userData, group.position);
  for (const face of cornerFaces ?? []) dot = Math.max(dot, facingDistance(camera, face));
  const facing = MathUtils.smoothstep(dot / distance, 0, 0.12);
  const overhead = MathUtils.smoothstep((camera.y - target.y) / distance, 0.8, 0.96);
  return MathUtils.lerp(height, Math.min(height, 0.48), facing * (1 - overhead));
}

export function createCameraRig(camera, canvas, container, invalidate) {
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.minPolarAngle = 0;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.screenSpacePanning = false;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const panBounds = new Box3();
  let bounds, rooms, goal;
  let preset = 'overview';
  let walls = [];
  let cutaway = 'auto';

  function manual() {
    preset = null;
    goal = null;
    invalidate();
  }

  function setPanBounds(target) {
    panBounds.min.set(bounds.minX, 0, bounds.minZ);
    panBounds.max.set(bounds.maxX, bounds.height, bounds.maxZ);
    panBounds.expandByPoint(target);
  }

  function update(dt) {
    if (goal) {
      const alpha = reduced?.matches ? 1 : 1 - Math.exp(-dt * 10);
      camera.position.lerp(goal.position, alpha);
      controls.target.lerp(goal.target, alpha);
      if (camera.position.distanceTo(goal.position) + controls.target.distanceTo(goal.target) < 0.001) {
        camera.position.copy(goal.position);
        controls.target.copy(goal.target);
        goal = null;
      }
    }
    const changed = controls.update(dt);
    const t = controls.target;
    if (!goal && !panBounds.containsPoint(t)) {
      camera.position.sub(t);
      panBounds.clampPoint(t, t);
      camera.position.add(t);
    }
    const near = Math.max(0.02, controls.getDistance() / 200);
    const far = controls.maxDistance * 3;
    if (Math.abs(camera.near - near) > near * 1e-6 || camera.far !== far) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
    let animating = false;
    for (const wall of walls) {
      const level = cutawayHeight(wall, camera.position, t, cutaway);
      const previous = wall.userData.level ?? level;
      const moving = !reduced?.matches && Math.abs(level - previous) > 0.001;
      clipWall(wall, moving ? MathUtils.damp(previous, level, 16, dt) : level);
      if (moving) animating = true;
    }
    return Boolean(goal || changed || animating);
  }

  function move(point, direction, distance, instant) {
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
    const target = panBounds.clampPoint(point, new Vector3());
    controls.maxDistance = Math.max(controls.maxDistance, distance * 2);
    distance = Math.max(controls.minDistance, distance);
    goal = { position: target.clone().addScaledVector(direction, distance), target };
    if (instant || reduced?.matches) {
      camera.position.copy(goal.position);
      controls.target.copy(target);
      goal = null;
      update(0);
    }
    invalidate();
  }

  function fitBounds(box = bounds, direction = camera.position.clone().sub(controls.target).normalize(), instant = false) {
    const { minX, maxX, minZ, maxZ, height, base = 0 } = box;
    const target = new Vector3((minX + maxX) / 2, base + height / 2, (minZ + maxZ) / 2);
    const right = new Vector3().crossVectors(camera.up, direction).normalize();
    const up = new Vector3().crossVectors(direction, right);
    const slope = Math.tan(camera.fov * Math.PI / 360);
    let distance = 1;
    for (const x of [minX, maxX]) for (const z of [minZ, maxZ]) for (const y of [base, base + height]) {
      const v = new Vector3(x, y, z).sub(target);
      distance = Math.max(distance, v.dot(direction) + 1.16 * Math.max(
        Math.abs(v.dot(right)) / camera.aspect, Math.abs(v.dot(up)),
      ) / slope);
    }
    preset = null;
    setPanBounds(target);
    move(target, direction, distance, instant);
  }

  function setCameraPreset(id, instant = false) {
    const room = rooms.find((r) => r.id === id);
    fitBounds(room?.bounds ?? bounds, id === 'top' ? top : overview, instant);
    preset = id;
  }

  function keydown(event) {
    if (event.target !== container || event.ctrlKey || event.metaKey || event.altKey || !bounds) return;
    const key = event.key.toLowerCase();
    const actions = {
      arrowleft: () => controls.rotateLeft(0.14), arrowright: () => controls.rotateLeft(-0.14),
      arrowup: () => controls.rotateUp(0.14), arrowdown: () => controls.rotateUp(-0.14),
      '+': () => controls.dollyIn(0.85), '=': () => controls.dollyIn(0.85), '-': () => controls.dollyOut(0.85),
      f: () => fitBounds(), 0: () => fitBounds(),
    };
    const id = ['overview', 'top', ...rooms.map((r) => r.id)][Number(key) - 1];
    if (!id && !Object.hasOwn(actions, key)) return;
    event.preventDefault();
    manual();
    if (id) setCameraPreset(id);
    else actions[key]();
  }

  controls.addEventListener('change', invalidate);
  controls.addEventListener('start', manual);
  container.addEventListener('keydown', keydown);
  return {
    controls, update, setCameraPreset, fitBounds,
    setCutaway(mode) {
      cutaway = mode;
      invalidate();
    },
    setModel(model, sections = []) {
      const first = !bounds;
      walls = sections.filter(({ userData }) => userData.roomSides.filter(Boolean).length === 1);
      bounds = model.bounds;
      rooms = model.rooms;
      controls.minDistance = 0.35;
      controls.maxDistance = 10 * Math.max(1, bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ, bounds.height);
      if (first || preset) {
        setCameraPreset(preset ?? 'overview', true);
      } else {
        setPanBounds(controls.target);
        controls.maxDistance = Math.max(controls.maxDistance, controls.getDistance());
        if (goal) {
          panBounds.expandByPoint(goal.target);
          controls.maxDistance = Math.max(controls.maxDistance, goal.position.distanceTo(goal.target));
        }
      }
    },
    resize() {
      if (bounds && preset) setCameraPreset(preset, true);
    },
    focusPoint(point, distance = 4) {
      preset = null;
      setPanBounds(point);
      move(point, overview, distance);
    },
    focusObject(object) {
      const { min, max } = new Box3().setFromObject(object);
      if (Number.isFinite(min.x)) fitBounds({
        minX: min.x, minZ: min.z, maxX: max.x, maxZ: max.z, base: min.y, height: max.y - min.y,
      }, overview);
    },
    dispose() {
      container.removeEventListener('keydown', keydown);
      controls.removeEventListener('start', manual);
      controls.removeEventListener('change', invalidate);
      controls.dispose();
    },
  };
}
