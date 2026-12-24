// Shared raw-mouse pointer lock helper for Cozy Arcade games.
// Requests unadjustedMovement with safe fallback and suppresses only the click that actually acquired lock.

export function createPointerLock(canvas, {
  doc = globalThis.document,
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  onChange = null,
  onError = null,
  suppressClickMs = 150,
} = {}) {
  const nativeLock = canvas && typeof canvas.requestPointerLock === 'function'
    ? canvas.requestPointerLock.bind(canvas)
    : null;
  let lastOptions = null;
  let suppressUntil = 0;
  let wasLocked = Boolean(doc && doc.pointerLockElement === canvas);

  const locked = () => Boolean(doc && canvas && doc.pointerLockElement === canvas);

  const handleChange = () => {
    const isLocked = locked();
    if (isLocked && !wasLocked) suppressUntil = now() + suppressClickMs;
    if (!isLocked) suppressUntil = 0;
    wasLocked = isLocked;
    onChange?.(isLocked);
  };

  const handleError = (event) => {
    suppressUntil = 0;
    onError?.(event);
  };

  doc?.addEventListener?.('pointerlockchange', handleChange);
  doc?.addEventListener?.('pointerlockerror', handleError);

  async function request() {
    if (!nativeLock) return false;
    if (locked()) return true;
    try {
      lastOptions = { unadjustedMovement: true };
      const p = nativeLock(lastOptions);
      if (p && typeof p.then === 'function') await p;
      return locked();
    } catch {
      try {
        lastOptions = {};
        const p = nativeLock();
        if (p && typeof p.then === 'function') await p;
        return locked();
      } catch (err) {
        suppressUntil = 0;
        onError?.(err);
        return false;
      }
    }
  }

  function release() {
    suppressUntil = 0;
    try {
      if (locked()) doc?.exitPointerLock?.();
    } catch { /* ignore */ }
  }

  function shouldSuppressClick() {
    if (!locked() || suppressUntil <= 0) return false;
    if (now() <= suppressUntil) {
      suppressUntil = 0;
      return true;
    }
    suppressUntil = 0;
    return false;
  }

  function patchCanvas() {
    if (!canvas || !nativeLock) return () => {};
    const prev = canvas.requestPointerLock;
    canvas.requestPointerLock = () => request();
    return () => {
      canvas.requestPointerLock = prev;
    };
  }

  function destroy() {
    doc?.removeEventListener?.('pointerlockchange', handleChange);
    doc?.removeEventListener?.('pointerlockerror', handleError);
  }

  return {
    locked,
    request,
    release,
    shouldSuppressClick,
    patchCanvas,
    destroy,
    get lastOptions() { return lastOptions; },
  };
}
