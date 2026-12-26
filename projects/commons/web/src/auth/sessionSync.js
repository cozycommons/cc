import { useState } from 'react';
import { authStorageKey, onStoredSessionMayChange } from './authHint.js';

const idOf = (session) => (session?.user ? `${session.user.id}:${session.user.is_anonymous ? 'anon' : ''}` : null);

function storedAccount() {
  let raw;
  try { raw = window.localStorage.getItem(authStorageKey()); } catch { return undefined; }
  if (!raw) return null;
  try { return idOf(JSON.parse(raw)); } catch { return null; }
}

// supabase-js broadcasts sign-ins and sign-outs to other open tabs, but a tab that was suspended
// (or has no BroadcastChannel) misses them, and supabase-js never reports a sign-out it missed.
// This compares the stored account with the last one reported and tells every
// onAuthStateChange listener on this client when they differ. The same account stays quiet, so
// token refreshes and tab switches cost nothing. getSession takes supabase-js's cross-tab lock,
// so this never refreshes a token a second time.
export function syncSessionAcrossTabs(client) {
  const { auth } = client;
  const subscribe = auth.onAuthStateChange.bind(auth);
  const listeners = new Set();
  let account; // undefined until supabase-js reports the first session
  let version = 0;
  let running = false;
  let queued = false;

  const note = (session) => { version += 1; account = idOf(session); };

  async function reconcile() {
    if (running) { queued = true; return; }
    running = true;
    try {
      do {
        queued = false;
        const stored = storedAccount();
        if (account === undefined || stored === undefined || stored === account) continue;
        const before = version;
        const { data, error } = await auth.getSession();
        if (before !== version) { queued = true; continue; }
        // A failed refresh, such as being offline, is not a sign-out.
        if (error || idOf(data.session) === account) continue;
        note(data.session);
        const event = data.session ? 'SIGNED_IN' : 'SIGNED_OUT';
        for (const listener of Array.from(listeners)) listener(event, data.session).catch((failure) => console.error(failure));
      } while (queued);
    } finally {
      running = false;
    }
  }
  const check = () => { reconcile().catch((failure) => console.error(failure)); };

  // Not awaited: supabase-js holds its lock while listeners run, and getSession waits for it.
  subscribe((_event, session) => { note(session); check(); });
  auth.onAuthStateChange = (callback) => {
    const listener = async (event, session) => callback(event, session);
    const { data: { subscription } } = subscribe(callback);
    listeners.add(listener);
    return { data: { subscription: { ...subscription, unsubscribe() { listeners.delete(listener); subscription.unsubscribe(); } } } };
  };
  onStoredSessionMayChange(check);
}

// Calls back with the current session and every later change. An auth event always beats the
// first getSession, which can resolve later with an older session.
export function followSession(supabase, callback) {
  let live = true;
  let changed = false;
  const first = (session, error) => { if (live && !changed) callback(session ?? null, error ?? null); };
  supabase.auth.getSession().then(({ data, error }) => first(data?.session, error), (error) => first(null, error));
  const { data } = supabase.auth.onAuthStateChange((_event, session) => {
    changed = true;
    if (live) callback(session ?? null, null);
  });
  return () => { live = false; data?.subscription?.unsubscribe?.(); };
}

// A React key that changes when the signed-in account signs out or is replaced, so nothing it
// loaded stays on screen for the next one. Signing in from signed out keeps the page as it is.
export function useAccountKey(userId) {
  const id = userId || null;
  const [seen, setSeen] = useState({ id, key: 0 });
  const next = seen.id === id ? seen : { id, key: seen.id ? seen.key + 1 : seen.key };
  if (next !== seen) setSeen(next);
  return next.key;
}
