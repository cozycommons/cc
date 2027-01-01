import { useSyncExternalStore } from 'react';
import { canBridge, legacy } from './legacy.js';
import { returnHere } from '@commons/auth/googleSignIn.js';

const signedOut = { status: 'signed-out', user: null, profile: null };
let state = { ...signedOut, status: 'loading' };
let initialization;
const listeners = new Set();
const returnKey = 'chefs.auth.return';
// Set once this browser has had an Apps session. From then on the old Commons session is never the
// signed-in account here, so no cook is written to the old store after its one-time import.
const appsKey = 'chefs.apps-session';
const current = () => state;

function usedApps() {
  try { return localStorage.getItem(appsKey) !== null; } catch { return false; }
}

function rememberApps() {
  try { localStorage.setItem(appsKey, '1'); } catch { /* storage can be blocked */ }
}

// A tab still on the old Commons session stops being signed in once any tab here has used Apps.
function leaveLegacy() {
  if (state.legacy && usedApps()) assign(signedOut);
}

function assign(next) {
  state = next;
  listeners.forEach((listener) => listener());
}

async function loadIdentity() {
  try {
    const response = await fetch('/api/chefs/health');
    if (!response.ok) throw new Error('Sign-in unavailable.');
    const { user } = await response.json();
    if (user) rememberApps();
    const profile = !user && canBridge() && !usedApps() ? await legacy('profile').catch(() => null) : null;
    if (profile && !usedApps()) { // another tab may have signed in to Apps while the bridge answered
      window.addEventListener('storage', leaveLegacy);
      assign({ status: 'signed-in', legacy: true, user: { id: profile.user_id }, profile });
      return;
    }
    assign(user ? { status: 'signed-in', user: { id: user }, profile: { user_id: user, display_name: 'You' } } : signedOut);
  } catch {
    assign(signedOut);
  }
}

export async function initializeIdentity() {
  initialization ??= loadIdentity();
  await initialization;
  return state;
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useCommonsIdentity = () => useSyncExternalStore(subscribe, current, current);

export function restoreSignInLocation() {
  try {
    const raw = sessionStorage.getItem(returnKey);
    sessionStorage.removeItem(returnKey);
    if (!raw || location.pathname !== '/') return;
    const url = new URL(raw);
    if (url.origin === location.origin && (url.pathname === '/' || url.pathname.startsWith('/chefs'))) {
      history.replaceState(history.state, '', url);
    }
  } catch { /* session storage is optional */ }
}

export async function signInToCommons() {
  // An open legacy session stays open, so its cooks can still be imported after this sign-in.
  if (appsSession()) await endAppsSession();
  try { sessionStorage.setItem(returnKey, returnHere() + location.hash); } catch { /* session storage is optional */ }
  location.assign('/_commons/login');
}

export const legacySession = () => state.legacy ? state.user.id : null;

// Every cook written to the old store goes through here. The check is repeated for each write
// because a sleeping tab can run before it hears that another one signed in to Apps.
export async function legacyWrite(operation, args) {
  if (usedApps()) {
    leaveLegacy();
    throw new Error('Your account changed. Reload Cozy Chefs.');
  }
  return legacy(operation, args);
}

export const appsSession = () => state.legacy ? null : state.user?.id;

async function endAppsSession() {
  const response = await fetch('/_commons/logout', { method: 'POST' });
  if (!response.ok) throw new Error('Could not sign out.');
}

export async function signOutOfCommons() {
  if (legacySession()) {
    await legacy('logout', { userId: legacySession() });
    location.reload();
    return;
  }
  await endAppsSession();
  location.reload();
}
