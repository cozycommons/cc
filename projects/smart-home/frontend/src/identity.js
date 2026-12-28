import { useSyncExternalStore } from 'react';
import { returnHere } from '@commons/auth/googleSignIn.js';

const signedOut = { status: 'signed-out', user: null, profile: null };
const returnKey = 'smart-home.auth.return';
const listeners = new Set();
let state = { ...signedOut, status: 'loading' };
let latestCheck = 0;

function assign(next) {
  state = next;
  listeners.forEach((listener) => listener());
}

/** Asks the edge who is signed in. An answer is dropped once a newer check has started. */
export async function refreshIdentity() {
  latestCheck += 1;
  const thisCheck = latestCheck;
  try {
    const response = await fetch('/api/smart-home/health', { cache: 'no-store' });
    if (!response.ok) throw new Error('Sign-in unavailable.');
    const { user } = await response.json();
    if (thisCheck !== latestCheck) return;
    if (state.status !== 'loading' && (state.user?.id ?? null) === user) return;
    assign(user ? { status: 'signed-in', user: { id: user }, profile: { user_id: user, display_name: 'You' } } : signedOut);
  } catch {
    // A failed check is not a sign-out. Only the first one decides what to show.
    if (thisCheck === latestCheck && state.status === 'loading') assign(signedOut);
  }
}

export function startIdentity() {
  void refreshIdentity();
  // Another tab may have signed out or switched accounts.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refreshIdentity(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted) void refreshIdentity(); });
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const current = () => state;
export const currentIdentity = current;
export const useCommonsIdentity = () => useSyncExternalStore(subscribe, current, current);

/** Sign-in always returns to "/", so put back the page it started from. */
export function restoreSignInLocation() {
  try {
    const raw = sessionStorage.getItem(returnKey);
    sessionStorage.removeItem(returnKey);
    if (!raw || window.location.pathname !== '/') return;
    const url = new URL(raw);
    if (url.origin === window.location.origin && url.pathname.startsWith('/smart-home')) {
      history.replaceState(history.state, '', url);
    }
  } catch { /* session storage is optional */ }
}

async function endSession() {
  const response = await fetch('/_commons/logout', { method: 'POST' });
  if (!response.ok) throw new Error('Could not sign out.');
}

export async function signInToCommons() {
  try { sessionStorage.setItem(returnKey, returnHere()); } catch { /* session storage is optional */ }
  if (state.user) await endSession();
  window.location.assign('/_commons/login');
}

export async function signOutOfCommons() {
  await endSession();
  window.location.reload();
}
