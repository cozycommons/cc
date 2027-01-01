import { useMemo, useSyncExternalStore } from 'react';

export const WATCHLIST_STORAGE_KEY = 'cozy-fridge:watchlist:v1';
export const MAX_WATCHLIST_ENTRIES = 500;

const MAX_ID_LEN = 200;
const EMPTY_SNAPSHOT = { list: [], ids: [], set: new Set() };

const listeners = new Set();
let lastRaw = null;
let lastSnapshot = EMPTY_SNAPSHOT;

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

function validId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LEN;
}

function validEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  const at = Number(entry.at);
  if (!validId(id) || !Number.isFinite(at) || at <= 0) return null;
  return { id, at };
}

function makeSnapshot(list) {
  const ids = list.map((entry) => entry.id);
  return { list, ids, set: new Set(ids) };
}

function readSnapshot() {
  const raw = readStorage(WATCHLIST_STORAGE_KEY);
  if (raw === lastRaw) return lastSnapshot;
  if (!raw) {
    lastRaw = raw;
    lastSnapshot = EMPTY_SNAPSHOT;
    return lastSnapshot;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    lastRaw = raw;
    lastSnapshot = EMPTY_SNAPSHOT;
    return lastSnapshot;
  }
  if (!Array.isArray(parsed)) {
    lastRaw = raw;
    lastSnapshot = EMPTY_SNAPSHOT;
    return lastSnapshot;
  }
  const seen = new Set();
  const clean = [];
  for (const rawEntry of parsed) {
    const entry = validEntry(rawEntry);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    clean.push(entry);
  }
  clean.sort((a, b) => b.at - a.at);
  const trimmed = clean.slice(0, MAX_WATCHLIST_ENTRIES);
  lastRaw = raw;
  lastSnapshot = trimmed.length > 0 ? makeSnapshot(trimmed) : EMPTY_SNAPSHOT;
  return lastSnapshot;
}

function persistList(list) {
  const trimmed = list.slice(0, MAX_WATCHLIST_ENTRIES);
  const serialized = JSON.stringify(trimmed);
  if (writeStorage(WATCHLIST_STORAGE_KEY, serialized)) {
    lastRaw = serialized;
    lastSnapshot = trimmed.length > 0 ? makeSnapshot(trimmed) : EMPTY_SNAPSHOT;
  }
  notify();
  return trimmed;
}

export function watchlistKeyForLibrary(libraryId) {
  return libraryId ? `library-${libraryId}` : '';
}

export function watchlistKeyForTitle(title) {
  return title?.slug || '';
}

export function readWatchlist() {
  return readSnapshot().list;
}

export function toggleWatchlist(id, now = Date.now()) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  const current = readWatchlist();
  if (!validId(cleanId)) return { list: current, added: false };
  if (current.some((entry) => entry.id === cleanId)) {
    const next = persistList(current.filter((entry) => entry.id !== cleanId));
    return { list: next, added: false };
  }
  const at = Number.isFinite(now) && now > 0 ? now : Date.now();
  const next = persistList([{ id: cleanId, at }, ...current]);
  return { list: next, added: true };
}

export function removeFromWatchlist(id) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  const current = readWatchlist();
  if (!cleanId || !current.some((entry) => entry.id === cleanId)) return current;
  return persistList(current.filter((entry) => entry.id !== cleanId));
}

function subscribe(listener) {
  listeners.add(listener);
  if (typeof window !== 'undefined') window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', listener);
  };
}

export function useWatchlist() {
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, () => EMPTY_SNAPSHOT);
  return useMemo(
    () => ({
      ids: snapshot.ids,
      set: snapshot.set,
      toggle: toggleWatchlist,
      remove: removeFromWatchlist,
    }),
    [snapshot],
  );
}
