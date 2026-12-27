import { Raycaster, Vector2 } from 'three';

export function pickable(object) {
  for (let node = object; node; node = node.parent) {
    if (!node.visible || node.userData.pickable === false || node.material?.visible === false) return false;
  }
  return true;
}

export function createPicker(canvas, camera, root, key) {
  const ray = new Raycaster();
  const pointer = new Vector2();
  return (event) => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    pointer.set(x * 2 / rect.width - 1, 1 - y * 2 / rect.height);
    ray.setFromCamera(pointer, camera);
    for (const { object } of ray.intersectObjects(root.children, true)) {
      if (!pickable(object)) continue;
      for (let node = object; node; node = node.parent) {
        if (node.userData[key]) return { [key]: node.userData[key], x, y };
      }
    }
    return null;
  };
}

export function bindPicking(canvas, pick, { select, hover, toggle }) {
  let start = null;
  let lastClick = null;
  const pointers = new Set();
  const primary = (event) => event.isPrimary !== false && event.button === 0;
  const dragged = (event) => Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) >= 6;
  const handlers = {
    pointerdown(event) {
      pointers.add(event.pointerId);
      start = pointers.size === 1 && primary(event) ? event : null;
      hover?.(null);
    },
    pointermove(event) {
      if (start && dragged(event)) start = null;
      if (!pointers.size && !event.buttons && event.pointerType !== 'touch' && event.isPrimary !== false) hover?.(pick(event));
    },
    pointerup(event) {
      pointers.delete(event.pointerId);
      const click = start && primary(event) && start.pointerId === event.pointerId && !dragged(event);
      start = null;
      lastClick = click ? pick(event) : null;
      if (click) select(lastClick);
    },
    pointercancel(event) {
      lastClick = null;
      handlers.pointerleave(event);
    },
    pointerleave(event) {
      pointers.delete(event.pointerId);
      start = null;
      hover?.(null);
    },
    dblclick(event) {
      if (primary(event) && lastClick && !pointers.size) toggle?.(lastClick);
    },
  };
  canvas.style.cursor = 'grab';
  for (const [type, fn] of Object.entries(handlers)) canvas.addEventListener(type, fn);
  return () => {
    for (const [type, fn] of Object.entries(handlers)) canvas.removeEventListener(type, fn);
  };
}
