import { resolveRuntimeServiceUrl } from '../runtimeConfig.js';

// This is only a loading hint. Supabase and the API still validate the session.
// `whenUnknown` is the answer when storage is blocked or the configuration is missing.
export function hasAuthHint(configuredUrl = import.meta.env.VITE_SUPABASE_URL, whenUnknown = false) {
  const markers = ['code', 'access_token', 'error', 'error_code', 'error_description'];
  const query = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (markers.some(key => query.has(key) || hash.has(key))) return true;
  try {
    const url = new URL(resolveRuntimeServiceUrl(configuredUrl));
    // Match supabase-js's default storage key, including custom/local hosts.
    return !!window.localStorage.getItem(`sb-${url.hostname.split('.')[0]}-auth-token`);
  } catch {
    return whenUnknown;
  }
}

let clientCreated = false;
const waiting = new Set();

export function noteAuthClientCreated() {
  clientCreated = true;
  for (const check of [...waiting]) check();
}

// False only when this browser certainly has no session, so nothing needs Supabase yet.
export function mayHaveSession(configuredUrl) {
  return clientCreated || hasAuthHint(configuredUrl, true);
}

// Calls back once, when this page or another tab starts a session or a client.
export function onceSessionPossible(callback, configuredUrl) {
  const stop = () => {
    waiting.delete(check);
    window.removeEventListener('storage', check);
    document.removeEventListener('visibilitychange', check);
  };
  const check = () => {
    if (!mayHaveSession(configuredUrl)) return;
    stop();
    callback();
  };
  waiting.add(check);
  window.addEventListener('storage', check);
  // A page restored from the back/forward cache misses storage events.
  document.addEventListener('visibilitychange', check);
  check();
  return stop;
}
