import * as THREE from "three";

// OrbitControls still owns mouse input and one-finger orbit. A pinch has one fixed scene
// anchor, and moves the eye and the orbit target together so zoom cannot turn the camera.
export function viewerGestures(controls, camera, pick, signal) {
  const options = { capture: true, signal };
  const canvas = controls.domElement, fingers = new Map(), taps = new Set();
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const forward = new THREE.Vector3(), offset = new THREE.Vector3();
  const anchor = new THREE.Vector3();
  let tap = null, pinch = null, damping;
  controls.touches.TWO = null;

  function pair() {
    const [a, b] = fingers.values();
    return {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, gap: Math.hypot(a.x - b.x, a.y - b.y)};
  }

  function cast({x, y}) {
    const r = canvas.getBoundingClientRect();
    ndc.set((x - r.left) / r.width * 2 - 1, 1 - (y - r.top) / r.height * 2);
    camera.updateMatrixWorld();
    ray.setFromCamera(ndc, camera);
  }

  function movePinch() {
    if (fingers.size !== 2 || !controls.enabled || !controls.enableZoom) { pinch = null; return; }
    const p = pair();
    if (p.gap < 4) return;
    cast(p);
    camera.getWorldDirection(forward);
    const radius = camera.position.distanceTo(controls.target);
    if (radius <= camera.near) return;
    if (!pinch) {
      // No surface under the fingers (sky or an unloaded map): anchor at the orbit target's depth.
      const hit = pick(ray);
      if (hit) anchor.copy(hit);
      else anchor.copy(camera.position).addScaledVector(ray.ray.direction, radius / ray.ray.direction.dot(forward));
      pinch = p;
      return;
    }
    const depth = offset.subVectors(anchor, camera.position).dot(forward);
    const scale = pinch.gap / p.gap;
    const wanted = Math.max(Math.max(controls.minDistance, camera.near * 2), radius * scale);
    const next = Math.min(controls.maxDistance, wanted);
    if (depth > camera.near) {
      // Keep the same world point on the midpoint ray even if that midpoint moves.
      const nextDepth = Math.max(camera.near * 2, depth * next / radius);
      camera.position.copy(anchor).addScaledVector(ray.ray.direction, -nextDepth / ray.ray.direction.dot(forward));
      controls.target.copy(camera.position).addScaledVector(forward, next);
      camera.updateMatrixWorld();
    }
    pinch = p;
  }

  canvas.addEventListener("pointerdown", e => {
    if (!controls.enabled) return;
    if (e.pointerType === "touch") {
      if (!fingers.size) {
        damping = controls.enableDamping;
        controls.enableDamping = false;
        controls.update();
      }
      fingers.set(e.pointerId, {x: e.clientX, y: e.clientY});
      canvas.setPointerCapture(e.pointerId);
      if (fingers.size > 1) { tap = null; pinch = null; movePinch(); return; }
    }
    if (e.button === 0) tap = {id: e.pointerId, x: e.clientX, y: e.clientY};
  }, options);
  canvas.addEventListener("pointermove", e => {
    if (tap?.id === e.pointerId && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 8) tap = null;
    if (fingers.has(e.pointerId)) {
      fingers.set(e.pointerId, {x: e.clientX, y: e.clientY});
      if (fingers.size > 1) movePinch();
    }
  }, options);
  function end(e) {
    if (fingers.delete(e.pointerId)) {
      pinch = null;
      if (!fingers.size) controls.enableDamping = damping;
    }
    if (tap?.id !== e.pointerId) return;
    const clicked = e.type === "pointerup" && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 8;
    tap = null;
    if (clicked) for (const fn of taps) fn(e);
  }
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(event, end, options);
  return {onTap: fn => taps.add(fn)};
}
