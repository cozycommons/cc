import { useCallback, useMemo, useSyncExternalStore } from 'react';

export const LIVE_PREVIEW_KEY = 'cozy-fridge:live-preview:v1';

const listeners = new Set();

function readStorage(key) {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

export function readLivePreviewPref() {
  const raw = readStorage(LIVE_PREVIEW_KEY);
  return raw !== '0' && raw !== 'false';
}

export function saveLivePreviewPref(enabled) {
  const next = Boolean(enabled);
  writeStorage(LIVE_PREVIEW_KEY, next ? '1' : '0');
  notify();
  return next;
}

function subscribe(listener) {
  listeners.add(listener);
  if (typeof window !== 'undefined') window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', listener);
  };
}

export function useLivePreviewPref() {
  const enabled = useSyncExternalStore(subscribe, readLivePreviewPref, () => true);

  const setEnabled = useCallback((next) => {
    saveLivePreviewPref(next);
  }, []);

  const toggle = useCallback(() => {
    saveLivePreviewPref(!readLivePreviewPref());
  }, []);

  return useMemo(() => ({ enabled, setEnabled, toggle }), [enabled, setEnabled, toggle]);
}
