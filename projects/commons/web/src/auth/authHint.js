import { resolveRuntimeServiceUrl } from '../runtimeConfig.js';

// supabase-js's default storage key, including custom/local hosts.
export function authStorageKey(configuredUrl = import.meta.env.VITE_SUPABASE_URL) {
  return `sb-${new URL(resolveRuntimeServiceUrl(configuredUrl)).hostname.split('.')[0]}-auth-token`;
}

// Calls back whenever another tab may have changed the stored session: it wrote to storage,
// or this page was in the background or the back/forward cache, where events can be missed.
export function onStoredSessionMayChange(callback) {
  const stored = (event) => {
    try { if (event.key && event.key !== authStorageKey()) return; } catch { /* configuration is missing */ }
    callback();
  };
  const visible = () => { if (document.visibilityState !== 'hidden') callback(); };
  const restored = (event) => { if (event.persisted) callback(); };
  window.addEventListener('storage', stored);
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('pageshow', restored);
  return () => {
    window.removeEventListener('storage', stored);
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pageshow', restored);
  };
}

// This is only a loading hint. Supabase and the API still validate the session.
// `whenUnknown` is the answer when storage is blocked or the configuration is missing.
export function hasAuthHint(configuredUrl = import.meta.env.VITE_SUPABASE_URL, whenUnknown = false) {
  const markers = ['code', 'access_token', 'error', 'error_code', 'error_description'];
  const query = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (markers.some(key => query.has(key) || hash.has(key))) return true;
  try {
    return !!window.localStorage.getItem(authStorageKey(configuredUrl));
  } catch {
    return whenUnknown;
  }
}

let clientCreated = false;
const waiting = new Set();

export function noteAuthClientCreated() {
  clientCreated = true;
  for (const check of waiting) check();
}

// False only when this browser certainly has no session, so nothing needs Supabase yet.
export function mayHaveSession(configuredUrl) {
  return clientCreated || hasAuthHint(configuredUrl, true);
}

// Calls back once, when this page or another tab starts a session or a client.
export function onceSessionPossible(callback, configuredUrl) {
  let stopListening = () => {};
  const stop = () => {
    waiting.delete(check);
    stopListening();
  };
  const check = () => {
    if (!mayHaveSession(configuredUrl)) return;
    stop();
    callback();
  };
  waiting.add(check);
  stopListening = onStoredSessionMayChange(check);
  check();
  return stop;
}
