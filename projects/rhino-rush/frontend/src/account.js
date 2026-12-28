import { useSyncExternalStore } from 'react';

const returnKey = 'rhino-rush:return';
const listeners = new Set();
let user; // undefined until the first answer, null for a guest
let settled = false; // whether `user` came from the server, not from a check that failed or is still running
let generation = 0; // a newer check or a sign-out makes older answers void

function assign(next) {
  user = next;
  for (const listener of listeners) listener();
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useAccount = () => useSyncExternalStore(subscribe, () => user);

export async function loadAccount() {
  const turn = ++generation;
  settled = false;
  let next = user ?? null; // a failed check changes nothing, and is made again later
  let answered = false;
  try {
    const response = await fetch('/api/rhino-rush/health', { cache: 'no-store' });
    if (response.ok) {
      next = (await response.json()).user_id ?? null;
      answered = true;
    }
  } catch {
    // The game plays the same for a guest.
  }
  if (turn !== generation) return;
  settled = answered;
  assign(next);
}

function recheck() {
  if (!settled && document.visibilityState === 'visible') void loadAccount();
}

export function watchAccount() {
  window.addEventListener('online', recheck);
  document.addEventListener('visibilitychange', recheck);
  void loadAccount();
}

// Sign-in always returns to the front page, so keep the scene for the way back.
export function rememberScene() {
  try {
    sessionStorage.setItem(returnKey, location.search);
  } catch {
    // Storage can be blocked.
  }
}

export function restoreScene() {
  try {
    const search = sessionStorage.getItem(returnKey);
    sessionStorage.removeItem(returnKey);
    if (search && !location.search) history.replaceState(history.state, '', '/' + search);
  } catch {
    // Storage can be blocked.
  }
}

export async function signOut() {
  const response = await fetch('/_commons/logout', { method: 'POST' });
  if (!response.ok) throw new Error('Could not sign out.');
  generation++;
  settled = true;
  assign(null);
}

// Never holds up the game: a run that cannot be saved is dropped.
export async function reportRun(run) {
  if (!settled) await loadAccount();
  if (!user) return;
  try {
    const response = await fetch('/api/rhino-rush/scores', {
      method: 'POST',
      keepalive: true, // clearing a freeway loads the next page
      headers: { 'Content-Type': 'application/json', 'X-Rhino-Account': user },
      body: JSON.stringify(run),
    });
    if (response.status === 401 || response.status === 409) await loadAccount();
  } catch {
    // Offline, or the page is closing.
  }
}
