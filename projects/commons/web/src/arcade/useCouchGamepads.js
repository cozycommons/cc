import { useCallback, useEffect, useRef, useState } from 'react';

const FOCUSABLE_SELECTOR = [
  'button:not(:disabled):not([aria-disabled="true"])',
  'a[href]:not([aria-disabled="true"])',
  'select:not(:disabled)',
  '[role="tab"]:not([disabled]):not([aria-disabled="true"]):not([data-disabled])',
  '[role="radio"]:not([disabled]):not([aria-disabled="true"]):not([data-disabled])',
  'input:not(:disabled):not([type="hidden"])',
  'summary',
].join(', ');

const OVERLAY_SELECTOR = '.arcade-drawer, [role="dialog"]';
const STICK_DEADZONE = 0.55;
const INITIAL_REPEAT_MS = 280;
const REPEAT_INTERVAL_MS = 140;
const CONFIRM_BACK_WINDOW_MS = 3000;
const activePollers = new Set();

export function shortGamepadName(id) {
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

export function readConnectedPads() {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return [];
  try {
    return Array.from(navigator.getGamepads()).filter((g) => g && g.connected).slice(0, 4);
  } catch {
    return [];
  }
}

function setCouchFocus(enabled) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (enabled) document.documentElement.dataset.couchFocus = 'true';
  else delete document.documentElement.dataset.couchFocus;
}

function setCouchMode(enabled) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (enabled) document.documentElement.dataset.couch = 'true';
  else {
    delete document.documentElement.dataset.couch;
    delete document.documentElement.dataset.couchFocus;
  }
}

function isButtonPressed(pad, idx) {
  const btn = pad?.buttons?.[idx];
  return Boolean(btn && (btn.pressed || btn.value > 0.5));
}

function directionOf(pad) {
  const axX = pad?.axes?.[0] || 0;
  const axY = pad?.axes?.[1] || 0;
  if (isButtonPressed(pad, 12) || axY < -STICK_DEADZONE) return 'up';
  if (isButtonPressed(pad, 13) || axY > STICK_DEADZONE) return 'down';
  if (isButtonPressed(pad, 14) || axX < -STICK_DEADZONE) return 'left';
  if (isButtonPressed(pad, 15) || axX > STICK_DEADZONE) return 'right';
  return '';
}

function isNodeVisible(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.hidden || node.hasAttribute?.('inert') || node.getAttribute?.('aria-hidden') === 'true') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(node);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  }
  return true;
}

function isVisibleInScope(el, scope) {
  if (!el || el.disabled || el.getAttribute?.('aria-disabled') === 'true' || el.hasAttribute?.('data-disabled')) {
    return false;
  }
  let node = el;
  while (node && node !== document.documentElement) {
    if (!isNodeVisible(node)) return false;
    if (node.tagName === 'DETAILS' && !node.open && !(el.tagName === 'SUMMARY' && el.parentElement === node)) {
      return false;
    }
    if (node === scope) break;
    node = node.parentElement;
  }
  return true;
}

function findTopOpenOverlay() {
  if (typeof document === 'undefined') return null;
  const overlays = Array.from(document.querySelectorAll(OVERLAY_SELECTOR)).filter((el) => {
    let node = el;
    while (node && node !== document.documentElement) {
      if (!isNodeVisible(node)) return false;
      node = node.parentElement;
    }
    return true;
  });
  return overlays.length ? overlays[overlays.length - 1] : null;
}

function getFocusable(scope) {
  if (!scope || typeof scope.querySelectorAll !== 'function') return { items: [], hasLayout: false };
  const raw = Array.from(scope.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => isVisibleInScope(el, scope));
  const measured = raw.map((el) => ({ el, rect: el.getBoundingClientRect() }));
  const hasLayout = measured.some(({ rect }) => rect.width > 0 && rect.height > 0);
  const items = hasLayout ? measured.filter(({ rect }) => rect.width > 0 && rect.height > 0) : measured;
  return { items, hasLayout };
}

function findNextFocusable(scope, dir) {
  const { items, hasLayout } = getFocusable(scope);
  if (!items.length) return null;
  const curIdx = items.findIndex(({ el }) => el === document.activeElement);
  if (curIdx < 0) return items[0].el;

  if (hasLayout && items.length > 1) {
    const curRect = items[curIdx].rect;
    const cx = curRect.left + curRect.width / 2;
    const cy = curRect.top + curRect.height / 2;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < items.length; i += 1) {
      if (i === curIdx) continue;
      const r = items[i].rect;
      const dx = r.left + r.width / 2 - cx;
      const dy = r.top + r.height / 2 - cy;
      let primary = 0;
      let ortho = 0;
      if (dir === 'right') { if (dx <= 4) continue; primary = dx; ortho = Math.abs(dy); }
      else if (dir === 'left') { if (dx >= -4) continue; primary = -dx; ortho = Math.abs(dy); }
      else if (dir === 'down') { if (dy <= 4) continue; primary = dy; ortho = Math.abs(dx); }
      else if (dir === 'up') { if (dy >= -4) continue; primary = -dy; ortho = Math.abs(dx); }
      const score = primary + ortho * 2.5;
      if (score < bestScore) {
        bestScore = score;
        best = items[i].el;
      }
    }
    if (best) return best;
  }

  const delta = dir === 'down' || dir === 'right' ? 1 : -1;
  return items[(curIdx + delta + items.length) % items.length].el;
}

function stepSelect(select, delta) {
  if (!select || select.tagName !== 'SELECT' || !select.options?.length) return false;
  const len = select.options.length;
  const start = select.selectedIndex >= 0 ? select.selectedIndex : 0;
  for (let offset = 1; offset <= len; offset += 1) {
    const candidateIdx = (start + delta * offset + len * len) % len;
    const option = select.options[candidateIdx];
    if (option && !option.disabled) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
      if (setter) setter.call(select, option.value);
      else select.selectedIndex = candidateIdx;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
  }
  return false;
}

function stepTabsOrRadios(scope, delta) {
  const { items } = getFocusable(scope);
  const tabs = items.map((item) => item.el).filter((el) => el.getAttribute('role') === 'tab');
  if (tabs.length >= 2) {
    let cur = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.hasAttribute('data-selected'));
    if (cur < 0) cur = tabs.indexOf(document.activeElement);
    if (cur < 0) cur = 0;
    const next = tabs[(cur + delta + tabs.length) % tabs.length];
    setCouchFocus(true);
    next.focus();
    next.click();
    return true;
  }
  const active = document.activeElement;
  if (active?.getAttribute?.('role') === 'radio') {
    const group = active.closest('[role="radiogroup"]');
    if (group && scope.contains(group)) {
      const radios = items.map((item) => item.el).filter((el) => el.getAttribute('role') === 'radio' && group.contains(el));
      if (radios.length >= 2) {
        const cur = Math.max(0, radios.indexOf(active));
        const next = radios[(cur + delta + radios.length) % radios.length];
        setCouchFocus(true);
        next.focus();
        next.click();
        return true;
      }
    }
  }
  return false;
}

function closeOverlay(overlay, onCloseDrawer, restoreTarget) {
  if (typeof onCloseDrawer === 'function') {
    onCloseDrawer(overlay);
  } else {
    const closeBtn = overlay.querySelector('[data-couch-close], [aria-label="Close"], .arcade-drawer-head button')
      || Array.from(overlay.querySelectorAll('button:not(:disabled)')).find((btn) => /^(close|cancel)$/i.test(btn.textContent?.trim() || ''));
    if (closeBtn) {
      closeBtn.click();
    } else {
      const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      overlay.dispatchEvent(esc);
      if (!esc.defaultPrevented) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    }
  }
  if (restoreTarget && restoreTarget.isConnected && (!overlay.isConnected || !overlay.contains(document.activeElement))) {
    if (!document.activeElement || document.activeElement === document.body) {
      setCouchFocus(true);
      restoreTarget.focus();
    }
  }
}

function samePadList(a, b) {
  if (a.length !== b.length) return false;
  return a.every((pad, idx) => pad.index === b[idx].index && pad.slot === b[idx].slot && pad.name === b[idx].name);
}

export function useCouchGamepads({
  active = true,
  fallback = false,
  rootRef,
  onBack,
  onStart,
  onAccept,
  onCloseDrawer,
  confirmBack = false,
} = {}) {
  const [pads, setPads] = useState([]);
  const [confirmingBack, setConfirmingBack] = useState(false);

  const activeRef = useRef(active);
  const fallbackRef = useRef(fallback);
  const rootRefRef = useRef(rootRef);
  const onBackRef = useRef(onBack);
  const onStartRef = useRef(onStart);
  const onAcceptRef = useRef(onAccept);
  const onCloseDrawerRef = useRef(onCloseDrawer);
  const confirmBackRef = useRef(confirmBack);

  activeRef.current = active;
  fallbackRef.current = fallback;
  rootRefRef.current = rootRef;
  onBackRef.current = onBack;
  onStartRef.current = onStart;
  onAcceptRef.current = onAccept;
  onCloseDrawerRef.current = onCloseDrawer;
  confirmBackRef.current = confirmBack;

  const confirmUntilRef = useRef(0);
  const confirmTimerRef = useRef(null);
  const lastOutsideFocusRef = useRef(null);

  const clearConfirm = useCallback(() => {
    confirmUntilRef.current = 0;
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmingBack(false);
  }, []);

  useEffect(() => {
    if (!confirmBack || !active) clearConfirm();
  }, [confirmBack, active, clearConfirm]);

  useEffect(() => () => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    if (readConnectedPads().length === 0) setCouchMode(false);
  }, []);

  const testRumble = useCallback(() => {
    const current = readConnectedPads();
    current.forEach((pad, idx) => {
      setTimeout(() => pulsePad(pad, 130), idx * 90);
    });
    return current.length;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const onFocusIn = (event) => {
      const target = event.target;
      if (!target || target.nodeType !== 1) return;
      if (!target.closest?.(OVERLAY_SELECTOR)) {
        lastOutsideFocusRef.current = target;
      }
    };
    const onPointerDown = () => {
      setCouchFocus(false);
    };
    document.addEventListener('focusin', onFocusIn);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  useEffect(() => {
    if (
      typeof window === 'undefined'
      || typeof navigator === 'undefined'
      || typeof navigator.getGamepads !== 'function'
      || typeof window.requestAnimationFrame !== 'function'
    ) {
      return undefined;
    }

    let mounted = true;
    let rafId = 0;
    let hasConnected = false;
    const pollerToken = { fallback: Boolean(fallback) };
    if (active) activePollers.add(pollerToken);
    const prevButtonsByPad = new Map();
    const prevDirByPad = new Map();
    const nextRepeatAtByPad = new Map();

    const yieldedToPrimary = () => {
      if (!fallbackRef.current) return false;
      for (const entry of activePollers) {
        if (!entry.fallback) return true;
      }
      return false;
    };

    const snapshotButtons = (current) => {
      prevButtonsByPad.clear();
      prevDirByPad.clear();
      nextRepeatAtByPad.clear();
      for (const pad of current) {
        const map = new Map();
        for (const btnIdx of [0, 1, 4, 5, 9]) map.set(btnIdx, isButtonPressed(pad, btnIdx));
        prevButtonsByPad.set(pad.index, map);
        prevDirByPad.set(pad.index, directionOf(pad));
      }
    };

    const resolveRoot = () => (
      rootRefRef.current?.current
      || document.querySelector('.halo-lobby-page')
      || document.querySelector('.arcade')
      || document.body
    );

    const schedule = () => {
      if (mounted && activeRef.current && hasConnected && !rafId) {
        rafId = window.requestAnimationFrame(poll);
      }
    };

    const syncPads = (pulseIndex = -1, snapshot = false) => {
      const current = readConnectedPads();
      hasConnected = current.length > 0;
      if (hasConnected) setCouchMode(true);
      const mapped = current.map((p, idx) => ({ index: p.index, slot: idx + 1, name: shortGamepadName(p.id) }));
      setPads((prev) => (samePadList(prev, mapped) ? prev : mapped));
      const activeIndices = new Set(current.map((p) => p.index));
      for (const idx of prevButtonsByPad.keys()) {
        if (!activeIndices.has(idx)) {
          prevButtonsByPad.delete(idx);
          prevDirByPad.delete(idx);
          nextRepeatAtByPad.delete(idx);
        }
      }
      if (snapshot) snapshotButtons(current);
      if (pulseIndex >= 0) {
        const hit = current.find((p) => p.index === pulseIndex);
        if (hit) pulsePad(hit, 95);
      }
      schedule();
    };

    const edge = (pad, btnIdx) => {
      let map = prevButtonsByPad.get(pad.index);
      if (!map) {
        map = new Map();
        prevButtonsByPad.set(pad.index, map);
      }
      const cur = isButtonPressed(pad, btnIdx);
      const was = map.get(btnIdx) || false;
      map.set(btnIdx, cur);
      return cur && !was;
    };

    const poll = () => {
      rafId = 0;
      if (!mounted || !activeRef.current) return;
      const current = readConnectedPads();
      hasConnected = current.length > 0;
      if (!hasConnected) return;
      if (yieldedToPrimary()) {
        snapshotButtons(current);
        schedule();
        return;
      }

      const now = performance.now();
      const overlay = findTopOpenOverlay();
      const scope = overlay || resolveRoot();

      for (const pad of current) {
        const dir = directionOf(pad);
        const prevDir = prevDirByPad.get(pad.index) || '';
        prevDirByPad.set(pad.index, dir);

        if (dir) {
          setCouchMode(true);
          const isFresh = dir !== prevDir;
          const nextAt = nextRepeatAtByPad.get(pad.index) || 0;
          if (isFresh || now >= nextAt) {
            nextRepeatAtByPad.set(pad.index, now + (isFresh ? INITIAL_REPEAT_MS : REPEAT_INTERVAL_MS));
            clearConfirm();
            const target = findNextFocusable(scope, dir);
            if (target) {
              setCouchFocus(true);
              target.focus();
              target.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
            }
          }
        } else {
          nextRepeatAtByPad.delete(pad.index);
        }

        const aPressed = edge(pad, 0);
        const bPressed = edge(pad, 1);
        const lbPressed = edge(pad, 4);
        const rbPressed = edge(pad, 5);
        const startPressed = edge(pad, 9);

        if (aPressed || bPressed || lbPressed || rbPressed || startPressed) {
          setCouchMode(true);
        }

        if (aPressed) {
          clearConfirm();
          if (!overlay && typeof onAcceptRef.current === 'function') {
            onAcceptRef.current();
          } else {
            const focused = document.activeElement;
            if (focused && scope?.contains?.(focused)) {
              if (focused.tagName === 'SELECT') {
                setCouchFocus(true);
                stepSelect(focused, 1);
              } else if (focused.tagName === 'INPUT' && ['text', 'search', 'email', 'url'].includes(focused.type)) {
                setCouchFocus(true);
                focused.focus();
              } else {
                setCouchFocus(true);
                focused.click();
              }
            } else {
              const first = findNextFocusable(scope, 'down');
              if (first) {
                setCouchFocus(true);
                first.focus();
              }
            }
          }
        }

        if (lbPressed || rbPressed) {
          clearConfirm();
          const delta = rbPressed ? 1 : -1;
          const focused = document.activeElement;
          if (focused?.tagName === 'SELECT' && scope?.contains?.(focused)) {
            setCouchFocus(true);
            stepSelect(focused, delta);
          } else {
            stepTabsOrRadios(scope, delta);
          }
        }

        if (startPressed) {
          clearConfirm();
          if (!overlay && typeof onStartRef.current === 'function') {
            onStartRef.current();
          }
        }

        if (bPressed) {
          if (overlay) {
            clearConfirm();
            setCouchFocus(true);
            closeOverlay(overlay, onCloseDrawerRef.current, lastOutsideFocusRef.current);
          } else if (typeof onBackRef.current === 'function') {
            if (!confirmBackRef.current) {
              onBackRef.current();
            } else if (now < confirmUntilRef.current) {
              clearConfirm();
              onBackRef.current();
            } else {
              confirmUntilRef.current = now + CONFIRM_BACK_WINDOW_MS;
              setConfirmingBack(true);
              if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
              confirmTimerRef.current = setTimeout(() => {
                confirmUntilRef.current = 0;
                confirmTimerRef.current = null;
                setConfirmingBack(false);
              }, CONFIRM_BACK_WINDOW_MS);
            }
          }
        }
      }

      schedule();
    };

    const onConnected = (e) => syncPads(e.gamepad ? e.gamepad.index : -1, false);
    const onDisconnected = () => syncPads(-1, false);
    window.addEventListener('gamepadconnected', onConnected);
    window.addEventListener('gamepaddisconnected', onDisconnected);

    syncPads(-1, true);

    return () => {
      mounted = false;
      activePollers.delete(pollerToken);
      if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
      window.removeEventListener('gamepadconnected', onConnected);
      window.removeEventListener('gamepaddisconnected', onDisconnected);
    };
  }, [active, fallback, clearConfirm]);

  return {
    pads,
    count: pads.length,
    anyConnected: pads.length > 0,
    confirmingBack,
    testRumble,
  };
}
