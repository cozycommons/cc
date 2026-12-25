// Shared raw-mouse pointer lock helper for Cozy Arcade games.
// Handles unadjustedMovement fallback without losing Safari user activation, Chromium's ~1.3 s post-Esc cooldown,
// first-frame post-lock mouse spike filtering, refusal-safe click suppression, and fullscreen keyboard.lock().

// Never capture Escape by default so fullscreen Esc exits immediately unless a game opts in.
const DEFAULT_LOCK_KEYS = Object.freeze(['Tab', 'KeyW', 'KeyA', 'KeyS', 'KeyD']);

export function createPointerLock(canvas, {
  doc = globalThis.document,
  nav = globalThis.navigator,
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  onChange = null,
  onError = null,
  suppressClickMs = 150,
  escCooldownMs = 1300,
  dropInitialMoves = 1,
  maxInitialDelta = 250,
  eventWaitMs = 500,
} = {}) {
  const nativeLock = canvas && typeof canvas.requestPointerLock === 'function'
    ? canvas.requestPointerLock.bind(canvas)
    : null;
  let lastOptions = null;
  let unadjustedSupported = true;
  let pendingRequest = null;
  let suppressUntil = 0;
  let cooldownUntil = 0;
  let remainingDrop = 0;
  let wasLocked = Boolean(doc && doc.pointerLockElement === canvas);
  let promiseRequestsInFlight = 0;
  let sawErrorDuringPromise = false;
  let pendingPromiseErrorEvents = 0;
  let lastPromiseRejectAt = -Infinity;

  const locked = () => Boolean(doc && canvas && doc.pointerLockElement === canvas);

  const syncLockState = () => {
    const isLocked = locked();
    if (isLocked && !wasLocked) {
      suppressUntil = now() + suppressClickMs;
      cooldownUntil = 0;
      remainingDrop = Math.max(0, dropInitialMoves);
      wasLocked = true;
      onChange?.(true);
    } else if (!isLocked && wasLocked) {
      suppressUntil = 0;
      cooldownUntil = now() + escCooldownMs;
      remainingDrop = 0;
      wasLocked = false;
      onChange?.(false);
    }
    return isLocked;
  };

  const handleChange = () => {
    syncLockState();
  };

  const handleError = (event) => {
    suppressUntil = 0;
    if (promiseRequestsInFlight > 0) {
      sawErrorDuringPromise = true;
      return;
    }
    if (pendingPromiseErrorEvents > 0 && now() - lastPromiseRejectAt <= 50) {
      pendingPromiseErrorEvents -= 1;
      return;
    }
    onError?.(event);
  };

  doc?.addEventListener?.('pointerlockchange', handleChange);
  doc?.addEventListener?.('pointerlockerror', handleError);

  function invokeLock(options) {
    lastOptions = options ?? {};
    if (!doc?.addEventListener) {
      return Promise.resolve(options ? nativeLock(options) : nativeLock()).then(() => syncLockState());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let tracksPromise = false;
      const cleanup = () => {
        clearTimeout(timer);
        doc.removeEventListener('pointerlockchange', onDoneChange);
        doc.removeEventListener('pointerlockerror', onDoneError);
        if (tracksPromise) {
          tracksPromise = false;
          promiseRequestsInFlight = Math.max(0, promiseRequestsInFlight - 1);
        }
      };
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        const isLocked = syncLockState();
        resolve(ok || isLocked);
      };
      const onDoneChange = () => finish(locked());
      const onDoneError = () => finish(false);
      const timer = setTimeout(() => finish(locked()), eventWaitMs);
      doc.addEventListener('pointerlockchange', onDoneChange);
      doc.addEventListener('pointerlockerror', onDoneError);
      try {
        const res = options ? nativeLock(options) : nativeLock();
        if (res && typeof res.then === 'function') {
          // Promise-returning browsers (Chrome, Safari/WebKit) settle authoritatively via the promise;
          // detach pointerlockerror so it cannot race ahead and swallow NotSupportedError.
          tracksPromise = true;
          sawErrorDuringPromise = false;
          promiseRequestsInFlight += 1;
          doc.removeEventListener('pointerlockerror', onDoneError);
          res.then(
            () => finish(locked()),
            (err) => {
              if (settled) return;
              settled = true;
              if (!sawErrorDuringPromise) {
                pendingPromiseErrorEvents += 1;
                lastPromiseRejectAt = now();
              }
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

  function request() {
    if (!nativeLock) return Promise.resolve(false);
    if (locked()) return Promise.resolve(true);
    if (pendingRequest) return pendingRequest;
    const run = (async () => {
      try {
        if (unadjustedSupported) {
          try {
            const ok = await invokeLock({ unadjustedMovement: true });
            return ok || locked();
          } catch (err) {
            if (!err || err.name !== 'NotSupportedError') {
              suppressUntil = 0;
              onError?.(err);
              return false;
            }
            // Cache unsupported so subsequent user gestures invoke plain requestPointerLock() synchronously on Safari.
            unadjustedSupported = false;
          }
          if (locked()) return true;
        }
        try {
          return await invokeLock(null);
        } catch (err) {
          suppressUntil = 0;
          onError?.(err);
          return false;
        }
      } finally {
        if (pendingRequest === run) pendingRequest = null;
      }
    })();
    pendingRequest = run;
    return run;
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

  function cooldownRemainingMs() {
    if (locked() || cooldownUntil <= 0) return 0;
    return Math.max(0, Math.round(cooldownUntil - now()));
  }

  // Filters the notorious single-frame Windows/macOS jump on the first mousemove after lock acquisition.
  function filterDelta(dx, dy) {
    if (remainingDrop > 0) {
      remainingDrop -= 1;
      if (Math.abs(dx) > maxInitialDelta || Math.abs(dy) > maxInitialDelta) return [0, 0];
    }
    return [dx, dy];
  }

  async function lockKeyboard(keys = DEFAULT_LOCK_KEYS) {
    const kb = nav?.keyboard;
    if (!kb || typeof kb.lock !== 'function') return false;
    try {
      await kb.lock([...keys]);
      return true;
    } catch {
      return false;
    }
  }

  function unlockKeyboard() {
    try {
      nav?.keyboard?.unlock?.();
    } catch { /* ignore */ }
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
    unlockKeyboard();
    doc?.removeEventListener?.('pointerlockchange', handleChange);
    doc?.removeEventListener?.('pointerlockerror', handleError);
  }

  return {
    locked,
    request,
    release,
    shouldSuppressClick,
    cooldownRemainingMs,
    inCooldown: () => cooldownRemainingMs() > 0,
    filterDelta,
    lockKeyboard,
    unlockKeyboard,
    patchCanvas,
    destroy,
    get lastOptions() { return lastOptions; },
    get unadjustedSupported() { return unadjustedSupported; },
  };
}
