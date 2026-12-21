import { clearAccount } from './queryCache.js';

let accountId;
const accountChangeListeners = new Set();

export function setWorkoutAccount(id) {
  const next = id || undefined;
  if (accountId === next) return;
  const previous = accountId;
  for (const listener of accountChangeListeners) listener(previous);
  accountId = next;
  clearAccount(previous);
}

export function subscribeWorkoutAccountChange(listener) {
  accountChangeListeners.add(listener);
  return () => accountChangeListeners.delete(listener);
}

export function getWorkoutAccount() {
  return accountId;
}

export function workoutStorageKey(key) {
  return `workout:${accountId ?? "signed-out"}:${key}`;
}
