import { Ray, Vector3 } from "three";

// OrbitControls also calls update from pointer events. Accumulate those deltas
// and consume them just once per frame, preserving the original 60 Hz feel.
export function observerMotion(controls) {
  const position = new Vector3(), target = new Vector3();
  controls.enableDamping = true;
  controls.dampingFactor = 0;

  function update(dt) {
    controls.dampingFactor = 1 - 0.95 ** (60 * dt);
    controls.update();
    controls.dampingFactor = 0;
  }

  function cut() {
    if (!controls.enableDamping) return;
    position.copy(controls.object.position);
    target.copy(controls.target);
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
    controls.object.position.copy(position);
    controls.target.copy(target);
    controls.update();
  }

  return { update, cut };
}

export function followCamera() {
  const previous = new Vector3(), pivot = new Vector3();
  const ray = new Ray(), right = new Vector3(), up = new Vector3();
  let revision = -1, player, width, height, limit, distance;
  let releasing = false;

  function reset() {
    revision = -1;
    releasing = false;
    distance = Infinity;
  }
  reset();

  function resolve(camera, target, ground, subject, dt, out) {
    const reach = camera.position.distanceTo(target);
    if (!Number.isFinite(reach) || reach < 1e-4) { reset(); return false; }
    if (player !== subject || pivot.distanceToSquared(target) >= 4.5 ** 2) reset();
    const halfHeight = camera.near * Math.tan(camera.fov * Math.PI / 360) / camera.zoom;
    const halfWidth = halfHeight * camera.aspect;
    if (revision !== ground.revision || width !== halfWidth || height !== halfHeight ||
        previous.distanceToSquared(camera.position) > 1e-10 || pivot.distanceToSquared(target) > 1e-10) {
      player = subject;
      revision = ground.revision;
      previous.copy(camera.position);
      pivot.copy(target);
      width = halfWidth;
      height = halfHeight;
      ray.direction.subVectors(previous, pivot).divideScalar(reach);
      right.crossVectors(camera.up, ray.direction).normalize();
      up.crossVectors(ray.direction, right);
      ray.origin.copy(pivot);
      let hit = ground.rayDistance(ray, reach + 0.3);
      for (let i = 0; i < 4; i++) {
        ray.origin.copy(pivot).addScaledVector(right, i & 1 ? width : -width)
          .addScaledVector(up, i & 2 ? height : -height);
        hit = ground.rayDistance(ray, hit);
      }
      limit = hit >= reach + 0.3 ? Infinity : hit - Math.min(0.3, hit * 0.3);
    }
    const wanted = Math.min(reach, limit);
    releasing = wanted - distance > 0.001;
    distance = releasing ? wanted + (distance - wanted) * Math.exp(-dt / 0.16) : wanted;
    if (distance >= reach) {
      distance = Infinity;
      return false;
    }
    out.copy(target).addScaledVector(ray.direction, distance);
    return true;
  }

  return { resolve, reset, get releasing() { return releasing; } };
}
