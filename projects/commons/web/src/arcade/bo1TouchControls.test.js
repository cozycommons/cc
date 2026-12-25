import { describe, expect, it, vi } from 'vitest';
import { createTouchControls } from '../../../backend/arcade/bo1_web/touch-controls.mjs';

describe('BO1 touch controls prototype', () => {
  it('starts off by default, drives stick/look/buttons, and releases everything on cancel or disable', () => {
    const events = [];
    const onDown = (e) => events.push(['kd', e.code]);
    const onUp = (e) => events.push(['ku', e.code]);
    const onMDown = (e) => events.push(['md', e.button]);
    const onMUp = (e) => events.push(['mu', e.button]);
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('mousedown', onMDown);
    window.addEventListener('mouseup', onMUp);

    const injected = [];
    const mod = { _rex_input_inject_mouse_delta: vi.fn((dx, dy) => injected.push([dx, dy])) };
    const touch = createTouchControls({ doc: document, win: window, getModule: () => mod });
    try {
      expect(touch.isEnabled()).toBe(false);
      expect(touch.elements.root.hidden).toBe(true);
      touch.setEnabled(true);

      const lookDown = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.defineProperties(lookDown, { pointerId: { value: 2 }, clientX: { value: 200 }, clientY: { value: 150 } });
      const lookMove = new Event('pointermove', { bubbles: true, cancelable: true });
      Object.defineProperties(lookMove, { pointerId: { value: 2 }, clientX: { value: 210 }, clientY: { value: 145 } });
      const lookUp = new Event('pointerup', { bubbles: true, cancelable: true });
      Object.defineProperty(lookUp, 'pointerId', { value: 2 });
      touch.elements.lookZone.dispatchEvent(lookDown);
      touch.elements.lookZone.dispatchEvent(lookMove);
      touch.elements.lookZone.dispatchEvent(lookUp);
      expect(injected).toEqual([[16, -8]]);

      touch.elements.stick.getBoundingClientRect = () => ({ left: 0, top: 0, width: 132, height: 132 });
      const stickDown = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.defineProperties(stickDown, { pointerId: { value: 3 }, clientX: { value: 66 }, clientY: { value: 10 } });
      const stickUp = new Event('pointerup', { bubbles: true, cancelable: true });
      Object.defineProperty(stickUp, 'pointerId', { value: 3 });
      touch.elements.stick.dispatchEvent(stickDown);
      touch.elements.stick.dispatchEvent(stickUp);

      const shoot = touch.elements.cluster.querySelector('[data-action="shoot"]');
      shoot.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      shoot.dispatchEvent(new Event('pointercancel', { bubbles: true, cancelable: true }));

      const reload = touch.elements.cluster.querySelector('[data-action="reload"]');
      const pd = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.defineProperty(pd, 'pointerId', { value: 7 });
      reload.dispatchEvent(pd);
      touch.setEnabled(false);

      expect(events).toEqual([
        ['kd', 'KeyW'], ['kd', 'ShiftLeft'], ['ku', 'KeyW'], ['ku', 'ShiftLeft'],
        ['md', 0], ['mu', 0], ['kd', 'KeyR'], ['ku', 'KeyR'],
      ]);
    } finally {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('mousedown', onMDown);
      window.removeEventListener('mouseup', onMUp);
      touch.destroy();
    }
  });
});
