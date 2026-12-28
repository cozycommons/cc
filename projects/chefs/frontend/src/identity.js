import { useSyncExternalStore } from 'react';
import { canBridge, legacy } from './legacy.js';
import { returnHere } from '@commons/auth/googleSignIn.js';

const signedOut = { status: 'signed-out', user: null, profile: null };
let state = { ...signedOut, status: 'loading' };
let initialization;
const listeners = new Set();
const returnKey = 'chefs.auth.return';
const current = () => state;

function assign(next) {
  state = next;
  listeners.forEach((listener) => listener());
}

async function loadIdentity() {
  try {
    const response = await fetch('/api/chefs/health');
    if (!response.ok) throw new Error('Sign-in unavailable.');
    const { user } = await response.json();
    const profile = !user && canBridge() ? await legacy('profile').catch(() => null) : null;
    if (profile) {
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
  const current = new URL(returnHere());
  if (canBridge()) {
    const path = current.pathname + current.search + window.location.hash;
    window.location.assign(`https://cozycommons.dev/chefs-sign-in?${new URLSearchParams({ path })}`);
    return;
  }
  try { sessionStorage.setItem(returnKey, current.href); } catch { /* session storage is optional */ }
  if (state.user) await signOutOfCommons();
  window.location.assign('/_commons/login');
}

export const legacySession = () => state.legacy ? state.user.id : null;
export const appsSession = () => state.legacy ? null : state.user?.id;

export async function signOutOfCommons() {
  if (legacySession()) {
    await legacy('logout', { userId: legacySession() });
    location.reload();
    return;
  }
  const response = await fetch('/_commons/logout', { method: 'POST' });
  if (!response.ok) throw new Error('Could not sign out.');
  location.reload();
}
