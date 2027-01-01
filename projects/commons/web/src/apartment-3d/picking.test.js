import { expect, it, vi } from 'vitest';
import { bindPicking } from '@cozy/apartment-3d/picking.js';

it('keeps the last touch hit through pointerleave but drops it on cancellation', () => {
  const canvas = document.createElement('canvas');
  const toggle = vi.fn();
  const hit = { entityId: 'light' };
  const dispose = bindPicking(canvas, () => hit, { select: vi.fn(), toggle });
  const send = (type, pointerId) => canvas.dispatchEvent(Object.assign(
    new MouseEvent(type), { pointerId, pointerType: 'touch', isPrimary: true },
  ));
  for (const id of [1, 2]) {
    send('pointerdown', id);
    send('pointerup', id);
    send('pointerleave', id);
  }
  send('dblclick', 2);
  expect(toggle).toHaveBeenCalledExactlyOnceWith(hit);
  send('pointerdown', 3);
  send('pointercancel', 3);
  send('dblclick', 3);
  expect(toggle).toHaveBeenCalledOnce();
  dispose();
});
