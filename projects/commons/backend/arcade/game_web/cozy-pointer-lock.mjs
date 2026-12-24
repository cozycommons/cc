// Shared raw-mouse pointer lock helper for Cozy Arcade games.
// Requests unadjustedMovement with safe fallback and suppresses only the click that actually acquired lock.

export function createPointerLock(canvas, {
  doc = globalThis.document,
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  onChange = null,
  onError = null,
  suppressClickMs = 150,
  eventWaitMs = 500,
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

  function invokeLock(options) {
    lastOptions = options ?? {};
    if (!doc?.addEventListener) {
      return Promise.resolve(options ? nativeLock(options) : nativeLock()).then(() => locked());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        doc.removeEventListener('pointerlockchange', onDoneChange);
        doc.removeEventListener('pointerlockerror', onDoneError);
      };
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };
      const onDoneChange = () => finish(locked());
      const onDoneError = () => finish(false);
      const timer = setTimeout(() => finish(locked()), eventWaitMs);
      doc.addEventListener('pointerlockchange', onDoneChange);
      doc.addEventListener('pointerlockerror', onDoneError);
      try {
        const res = options ? nativeLock(options) : nativeLock();
        if (res && typeof res.then === 'function') {
          res.then(
            () => finish(locked()),
            (err) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(err);
            },
          );
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      }
    });
  }

  async function request() {
    if (!nativeLock) return false;
    if (locked()) return true;
    try {
      const ok = await invokeLock({ unadjustedMovement: true });
      if (ok) return true;
    } catch { /* fall back to standard pointer lock */ }
    if (locked()) return true;
    try {
      return await invokeLock(null);
    } catch (err) {
      suppressUntil = 0;
      onError?.(err);
      return false;
    }
  }

  function release() {
    suppressUntil = 0;
    try {
      if (locked()) doc?.exitPointerLock?.();
    } catch { /* ignore */ }
  }

  function shouldSuppressClick() {
    if (suppressUntil <= 0 || !locked()) return false;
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
