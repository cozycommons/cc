import { useCallback, useEffect, useRef, useState } from 'react';

function shortGamepadName(id) {
  const cleaned = String(id || 'Controller')
    .replace(/\s*\([^)]*(?:Vendor|STANDARD GAMEPAD)[^)]*\)/gi, '')
    .replace(/STANDARD GAMEPAD/gi, '')
    .replace(/XInput/gi, '')
    .replace(/\s*\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.length > 30 ? `${cleaned.slice(0, 29)}…` : (cleaned || 'Gamepad');
}

function pulsePad(pad, ms = 90) {
  try {
    const actuator = pad?.vibrationActuator;
    if (actuator && typeof actuator.playEffect === 'function') {
      actuator.playEffect('dual-rumble', { startDelay: 0, duration: ms, weakMagnitude: 0.45, strongMagnitude: 0.35 }).catch(() => {});
    }
  } catch { /* unsupported browser */ }
}

function readConnectedPads() {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return [];
  try {
    return Array.from(navigator.getGamepads()).filter((g) => g && g.connected).slice(0, 4);
  } catch {
    return [];
  }
}

export function useCouchGamepads({ onStart, onBack }) {
  const [pads, setPads] = useState([]);
  const onStartRef = useRef(onStart);
  const onBackRef = useRef(onBack);
  onStartRef.current = onStart;
  onBackRef.current = onBack;

  const testRumble = useCallback(() => {
    const current = readConnectedPads();
    current.forEach((pad, idx) => {
      setTimeout(() => pulsePad(pad, 130), idx * 90);
    });
    return current.length;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function' || typeof window.requestAnimationFrame !== 'function') {
      return undefined;
    }
    let active = true;
    let rafId = 0;
    let firstIndex = -1;
    let lastMoveAt = 0;
    const prevButtons = new Map();

    const syncPads = (pulseIndex = -1) => {
      const current = readConnectedPads();
      const nextIndex = current[0]?.index ?? -1;
      if (nextIndex !== firstIndex) prevButtons.clear();
      firstIndex = nextIndex;
      setPads(current.map((p, idx) => ({ index: p.index, slot: idx + 1, name: shortGamepadName(p.id) })));
      if (pulseIndex >= 0) {
        const hit = current.find((p) => p.index === pulseIndex);
        if (hit) pulsePad(hit, 95);
      }
    };

    const onConnected = (e) => {
      syncPads(e.gamepad ? e.gamepad.index : -1);
      if (!rafId) rafId = window.requestAnimationFrame(poll);
    };
    const onDisconnected = () => syncPads(-1);
    window.addEventListener('gamepadconnected', onConnected);
    window.addEventListener('gamepaddisconnected', onDisconnected);

    const poll = () => {
      rafId = 0;
      let p1;
      try { p1 = navigator.getGamepads()[firstIndex]; } catch { return; }
      if (p1) {
        const now = performance.now();
        const pressed = (idx) => Boolean(p1.buttons?.[idx]?.pressed);
        const edge = (idx) => {
          const cur = pressed(idx);
          const was = prevButtons.get(idx) || false;
          prevButtons.set(idx, cur);
          return cur && !was;
        };
        const axX = p1.axes?.[0] || 0;
        const axY = p1.axes?.[1] || 0;
        const dirNext = pressed(13) || pressed(15) || axY > 0.6 || axX > 0.6;
        const dirPrev = pressed(12) || pressed(14) || axY < -0.6 || axX < -0.6;
        if ((dirNext || dirPrev) && now - lastMoveAt > 180) {
          lastMoveAt = now;
          const root = document.querySelector('.halo-lobby-page');
          const list = root
            ? Array.from(root.querySelectorAll('button:not([disabled]), select:not([disabled]), a[href], [role="radio"]:not([data-disabled])')).filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            : [];
          if (list.length) {
            const curIdx = list.indexOf(document.activeElement);
            const nextIdx = curIdx < 0 ? 0 : (curIdx + (dirNext ? 1 : -1) + list.length) % list.length;
            list[nextIdx].focus();
            list[nextIdx].scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
          }
        }
        const aPressed = edge(0);
        const bPressed = edge(1);
        const startPressed = edge(9);
        if (aPressed) {
          const focused = document.activeElement;
          if (focused && focused.closest?.('.halo-lobby-page')) {
            if (focused.tagName === 'SELECT') {
              focused.selectedIndex = (focused.selectedIndex + 1) % focused.options.length;
              focused.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              focused.click();
            }
          }
        }
        if (startPressed && onStartRef.current) onStartRef.current();
        if (bPressed && onBackRef.current) onBackRef.current();
      } else {
        prevButtons.clear();
      }
      if (active && firstIndex >= 0) {
        rafId = window.requestAnimationFrame(poll);
      }
    };

    syncPads(-1);
    if (firstIndex >= 0) {
      rafId = window.requestAnimationFrame(poll);
    }
    return () => {
      active = false;
      if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
      window.removeEventListener('gamepadconnected', onConnected);
      window.removeEventListener('gamepaddisconnected', onDisconnected);
    };
  }, []);

  return { pads, testRumble };
}
