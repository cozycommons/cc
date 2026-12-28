import { Box3, Box3Helper, Group, Vector3 } from 'three';
import { buildArchitecture } from '@cozy/apartment-3d/architecture.js';
import { floorTop } from '@cozy/apartment-3d/materials.js';
import { bindPicking, createPicker } from '@cozy/apartment-3d/picking.js';
import { mountRuntime } from '@cozy/apartment-3d/runtime.js';
import { plan3DAdapter } from './plan3DAdapter';
import { elementBounds } from './geometry';

const unchanged = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function mountPlan3D(container, initialProps, callbacks) {
  return mountRuntime(container, callbacks, ({ scene, camera, canvas, rig, pool, materials, lights, onDispose }) => {
    const content = new Group();
    const selection = new Box3Helper(new Box3(), 0x008eef);
    selection.material.depthTest = false;
    selection.material.transparent = true;
    selection.renderOrder = 10;
    scene.add(content, selection);
    let document, architecture, model;
    function update({ scene: next, selectedId }) {
      if (!document || !unchanged(document.elements, next.elements) || !unchanged(document.rooms, next.rooms)) {
        if (architecture) pool.disposeOwned(architecture.root);
        model = plan3DAdapter(next);
        architecture = buildArchitecture(model, materials);
        content.add(pool.track(architecture.root));
        rig.setModel(model, architecture.refs.walls);
        lights.place(model.bounds);
        callbacks.onRooms?.(model.rooms);
      }
      document = next;
      const item = next.elements.find((e) => e.id === selectedId);
      selection.visible = Boolean(item);
      if (!item) return;
      const object = architecture.refs.objects.get(item.id);
      if (item.type === 'furniture' && object) {
        selection.box.setFromObject(object);
      } else {
        const { left, right, top, bottom } = elementBounds(item);
        const opening = model.openings.find((o) => o.id === item.id);
        const wall = model.walls.find((w) => w.id === item.id);
        const base = floorTop + (opening?.sill ?? 0);
        selection.box.set(
          new Vector3(left * 0.0254, base, top * 0.0254),
          new Vector3(right * 0.0254, base + (opening?.height ?? wall?.height ?? 0.02), bottom * 0.0254),
        );
      }
      selection.box.expandByScalar(0.02);
    }
    onDispose(bindPicking(canvas, createPicker(canvas, camera, content, 'elementId'), {
      select: (hit) => callbacks.onSelect?.(hit?.elementId ?? null),
      hover: (hit) => { canvas.style.cursor = hit ? 'pointer' : 'grab'; },
    }));
    update(initialProps);
    return {
      update, theme() { selection.material.color.copy(materials.selection.color); },
      api: {
        focusSelected() {
          if (!selection.visible) return;
          const { min, max } = selection.box;
          rig.fitBounds({ minX: min.x, maxX: max.x, minZ: min.z, maxZ: max.z, base: min.y, height: max.y - min.y });
        },
      },
    };
  });
}
