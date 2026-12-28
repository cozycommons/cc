import * as THREE from "three";

const segment = new THREE.Line3(), nearest = new THREE.Vector3();

export function throughSmoke(smokes, eye, target) {
  segment.set(eye, target);
  for (const core of smokes) {
    segment.closestPointToPoint(core.position, true, nearest);
    if (nearest.distanceToSquared(core.position) < core.userData.radius ** 2) return true;
  }
  return false;
}

export function withCameraActors(actors, eye, effects, hide, reveal, render) {
  const changed = [];
  try {
    for (const [id, actor] of actors) {
      const { body } = actor;
      const visible = id !== hide && (body.visible || (id === reveal && actor.hasPose)) &&
        !effects?.obscures(eye, body.position);
      if (visible === body.visible) continue;
      changed.push([body, body.visible]);
      body.visible = visible;
    }
    return render();
  } finally {
    for (const [body, visible] of changed) body.visible = visible;
  }
}

export function labelOcclusion(camera, map, eyeHeight, smokes) {
  const sight = new THREE.Raycaster(), target = new THREE.Vector3(), hits = [];

  function wallHit(actor) {
    sight.near = camera.near;
    sight.ray.origin.copy(camera.position);
    sight.ray.direction.subVectors(target, camera.position);
    sight.far = sight.ray.direction.length() - 0.05;
    sight.ray.direction.normalize();
    hits.length = 0;
    if (actor.blocker?.visible && sight.intersectObject(actor.blocker, false, hits).length) return true;
    for (const wall of map.walls) {
      if (wall === actor.blocker || !wall.visible) continue;
      if (sight.intersectObject(wall, false, hits).length) {
        actor.blocker = wall;
        return true;
      }
    }
    return false;
  }

  function blocked(actor, cache, side) {
    const index = side + 1;
    const wall = cache.hits[index];
    if (wall || (wall === false && !smokes.length)) return wall;
    target.copy(actor.body.position);
    target.y += side ? 0.48 : eyeHeight;
    if (side) {
      const x = target.x - camera.position.x, z = target.z - camera.position.z;
      const offset = side * 0.22 / (Math.hypot(x, z) || 1);
      target.x += z * offset;
      target.z -= x * offset;
    }
    if (smokes.length && throughSmoke(smokes, camera.position, target)) return true;
    return cache.hits[index] ??= wallHit(actor);
  }

  return (actor, time, playing) => {
    const pos = actor.body.position;
    const cache = actor.sight ??= { eye: new THREE.Vector3(), target: new THREE.Vector3(), hits: [] };
    const stationary = cache.eye.equals(camera.position) && cache.target.equals(pos);
    const recent = playing && time >= cache.t && time - cache.t < 0.1;
    const wallsChanged = cache.walls !== map.walls || cache.count !== map.walls.length;
    if (wallsChanged || (!stationary && !recent)) {
      if (wallsChanged) actor.blocker = null;
      cache.eye.copy(camera.position);
      cache.target.copy(pos);
      cache.t = time;
      cache.walls = map.walls;
      cache.count = map.walls.length;
      cache.hits.length = 0;
    }
    return blocked(actor, cache, 0) && blocked(actor, cache, -1) && blocked(actor, cache, 1);
  };
}
