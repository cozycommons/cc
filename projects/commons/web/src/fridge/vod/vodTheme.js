import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

export const THEME_STORAGE_KEY = 'cozy-fridge:theme:v1';
export const THEMES = ['system', 'dark', 'light'];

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

export function readFridgeTheme() {
  const raw = readStorage(THEME_STORAGE_KEY);
  return THEMES.includes(raw) ? raw : 'system';
}

export function saveFridgeTheme(theme) {
  if (!THEMES.includes(theme)) return;
  writeStorage(THEME_STORAGE_KEY, theme);
  notify();
}

export function nextFridgeTheme(theme) {
  const idx = THEMES.indexOf(theme);
  return THEMES[(idx + 1) % THEMES.length];
}

function subscribe(listener) {
  listeners.add(listener);
  if (typeof window !== 'undefined') window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', listener);
  };
}

export function useFridgeTheme() {
  const theme = useSyncExternalStore(subscribe, readFridgeTheme, () => 'system');

  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined;
    if (theme === 'system') {
      delete document.body.dataset.fridgeTheme;
    } else {
      document.body.dataset.fridgeTheme = theme;
    }
    return () => {
      delete document.body.dataset.fridgeTheme;
    };
  }, [theme]);

  const setTheme = useCallback((next) => {
    saveFridgeTheme(next);
  }, []);

  const cycleTheme = useCallback(() => {
    saveFridgeTheme(nextFridgeTheme(readFridgeTheme()));
  }, []);

  return useMemo(() => ({ theme, setTheme, cycleTheme }), [theme, setTheme, cycleTheme]);
}
