import { Vector3 } from 'three';

export function followCamera() {
  const focus = new Vector3();
  let initialized = false;
  return {
    reset() {
      initialized = false;
    },
    track(position, dt) {
      if (!initialized || !dt || focus.distanceToSquared(position) > 64) {
        initialized = true;
        return focus.copy(position);
      }
      const horizontal = 1 - Math.exp(-dt / 0.12);
      const vertical = 1 - Math.exp(-dt / 0.22);
      focus.x += (position.x - focus.x) * horizontal;
      focus.z += (position.z - focus.z) * horizontal;
      focus.y += (position.y - focus.y) * vertical;
      return focus;
    },
  };
}
