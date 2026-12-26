import { useSyncExternalStore } from 'react';
import { mayHaveSession, onceSessionPossible } from '../auth/authHint.js';
import { returnHere, withoutSignInError } from '../auth/googleSignIn.js';

// The signed-in Cozy Commons identity, shared by every project's header.
//
// One store per page: it loads the Supabase client after first paint (so
// signed-out pages such as the home page never wait on it, or fetch it until a
// session could exist), follows auth changes, and reads the Commons profile
// from GET /account. Until that answers, the header shows the name and photo
// this browser last saw for the account, or the session's name with a
// generated avatar. It never shows the Google photo:
// people choose their Commons photo. Any failure leaves the page usable and
// signed out rather than throwing into a product's render.

const SIGNED_OUT = { status: 'signed-out', user: null, profile: null };
let state = { status: 'loading', user: null, profile: null };
const LAST_PROFILE_KEY = 'commons.last-profile';
const RETRY_MS = [2000, 10000, 30000];
const listeners = new Set();
let started = false;
let client = null;
let generation = 0;

function set(next) {
  state = next;
  listeners.forEach((listener) => listener());
}

function lastProfile(user) {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_PROFILE_KEY));
    return saved?.user_id === user.id ? { display_name: saved.display_name, avatar_url: saved.avatar_url } : null;
  } catch { return null; }
}

function rememberProfile(profile) {
  try {
    if (!profile) localStorage.removeItem(LAST_PROFILE_KEY);
    else localStorage.setItem(LAST_PROFILE_KEY, JSON.stringify({
      user_id: profile.user_id, display_name: profile.display_name, avatar_url: profile.avatar_url ?? null,
    }));
  } catch { /* storage can be blocked */ }
}

export function sessionProfile(user) {
  const metadata = user?.user_metadata || {};
  return {
    user_id: user?.id,
    email: user?.email,
    display_name: metadata.full_name || metadata.name || user?.email?.split('@')[0] || 'You',
    avatar_url: null,
    ...(user && lastProfile(user)),
  };
}

async function apiBase() {
  const { getUrl } = await import('../api.js');
  return getUrl();
}

export async function commonsRequest(path, { method = 'GET', body, credentials } = {}) {
  const { data } = client ? await client.auth.getSession() : {};
  const token = data?.session?.access_token;
  if (!token) throw new Error('Sign in to manage your account.');
  const response = await fetch(`${await apiBase()}${path}`, {
    method,
    credentials,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof payload.detail === 'string' ? payload.detail : 'Something went wrong. Try again.');
    if (typeof payload.error?.code === 'string') error.code = payload.error.code;
    throw error;
  }
  return payload;
}

export function accountRequest(path, options) {
  return commonsRequest(`/account${path}`, options);
}

async function loadProfile(user, attempt = 0) {
  const current = ++generation;
  const wanted = () => current === generation && state.user?.id === user.id;
  try {
    const profile = await accountRequest('');
    if (wanted()) { rememberProfile(profile); set({ ...state, profile }); }
  } catch {
    if (attempt < RETRY_MS.length) setTimeout(() => { if (wanted()) loadProfile(user, attempt + 1); }, RETRY_MS[attempt]);
  }
}

function accept(session) {
  const user = session?.user ?? null;
  // Anonymous Supabase sessions (Dice guests) have no Commons account.
  if (!user || user.is_anonymous) { generation += 1; rememberProfile(null); set(SIGNED_OUT); return; }
  const sameUser = state.user?.id === user.id;
  set({ status: 'signed-in', user, profile: sameUser && state.profile ? state.profile : sessionProfile(user) });
  if (!sameUser) loadProfile(user);
}

async function connect() {
  try {
    const { getClient } = await import('../supabase.js');
    client = getClient();
    let changed = false;
    client.auth.onAuthStateChange((_event, session) => { changed = true; accept(session); });
    const { data } = await client.auth.getSession();
    if (!changed) accept(data?.session);
  } catch {
    set(SIGNED_OUT);
  }
}

function start() {
  if (!mayHaveSession()) accept(null);
  onceSessionPossible(connect);
}

function subscribe(listener) {
  listeners.add(listener);
  if (!started) { started = true; start(); }
  return () => listeners.delete(listener);
}

export function useCommonsIdentity() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

// Call after anything edits the name or photo so every header shows it.
export function refreshCommonsIdentity() {
  if (state.user) return loadProfile(state.user);
  return Promise.resolve();
}

export function showCommonsProfile(profile) {
  if (state.user && profile?.user_id === state.user.id) { generation += 1; rememberProfile(profile); set({ ...state, profile }); }
}

// Only allow same-origin relative return paths (and never loop back onto /account).
export function safeReturnTo(raw, origin = window.location.origin) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  try {
    const parsed = withoutSignInError(new URL(value, origin));
    if (parsed.origin !== origin) return null;
    if (parsed.pathname === '/account' || parsed.pathname.startsWith('/account/')) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function returnToFromReferrer(referrer = document.referrer, origin = window.location.origin) {
  if (!referrer) return null;
  try {
    const parsed = new URL(referrer);
    if (parsed.origin !== origin) return null;
    return safeReturnTo(`${parsed.pathname}${parsed.search}${parsed.hash}`, origin);
  } catch {
    return null;
  }
}

export async function signInToCommons(returnTo = null) {
  const { auth } = await import('../supabase.js');
  const safe = safeReturnTo(returnTo);
  await auth.signInWithGoogle(safe ? `${window.location.origin}${safe}` : returnHere());
}

export async function signOutOfCommons() {
  const { auth } = await import('../supabase.js');
  await auth.signOut();
}

export function commonsSupabase() {
  return client;
}

// Tests only: forget the page's store between renders.
export function resetCommonsIdentityForTests() {
  state = { status: 'loading', user: null, profile: null };
  listeners.clear();
  started = false;
  client = null;
  generation = 0;
}
