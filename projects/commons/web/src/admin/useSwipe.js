import { useEffect } from 'react';

const EDGE = 24;
const LOCK = 10;
const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function scrollsSideways(target, root) {
  for (let node = target; node && node !== root; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

// The page follows the finger. Vertical scrolling stays with the browser through touch-action: pan-y.
export function useSwipe(ref, { index, count, onChange, enabled }) {
  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return undefined;
    let start = null;
    const move = (x, time = 0) => {
      root.style.transition = time ? `transform ${time}ms ease-out` : 'none';
      root.style.transform = x ? `translateX(${x}px)` : '';
    };
    const down = (event) => {
      if (start) { start = null; move(0); return; }
      if (event.pointerType !== 'touch' || event.clientX < EDGE || event.clientX > window.innerWidth - EDGE) return;
      if (event.target.closest('input, textarea, select') || scrollsSideways(event.target, root)) return;
      start = { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, locked: false };
    };
    const drag = (event) => {
      if (start?.id !== event.pointerId) return;
      const x = event.clientX - start.x;
      if (!start.locked) {
        if (Math.abs(x) < LOCK || Math.abs(x) < Math.abs(event.clientY - start.y)) return;
        start.locked = true;
        root.setPointerCapture?.(event.pointerId);
      }
      const atEnd = x > 0 ? index === 0 : index === count - 1;
      move(atEnd ? x / 5 : x);
    };
    const up = (event) => {
      if (start?.id !== event.pointerId) return;
      const { x: from, at, locked } = start;
      start = null;
      if (!locked) return;
      const x = event.clientX - from, next = index + (x < 0 ? 1 : -1);
      const far = Math.abs(x) > window.innerWidth / 4 || Math.abs(x) / Math.max(1, event.timeStamp - at) > .4;
      if (event.type === 'pointercancel' || !far || next < 0 || next >= count) { move(0, 160); return; }
      onChange(next);
      window.scrollTo?.(0, 0);
      if (still()) { move(0); return; }
      move(x < 0 ? window.innerWidth / 2 : -window.innerWidth / 2);
      root.getBoundingClientRect();
      move(0, 200);
    };
    root.addEventListener('pointerdown', down);
    root.addEventListener('pointermove', drag);
    root.addEventListener('pointerup', up);
    root.addEventListener('pointercancel', up);
    return () => {
      root.removeEventListener('pointerdown', down);
      root.removeEventListener('pointermove', drag);
      root.removeEventListener('pointerup', up);
      root.removeEventListener('pointercancel', up);
    };
  }, [ref, index, count, onChange, enabled]);
}
