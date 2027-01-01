import { hasAuthHint, onStoredSessionMayChange } from '../auth/authHint.js';

export { hasAuthHint };

let loaded = null;
const observers = new Set();
async function loadAuth() {
  loaded ||= import('../supabase');
  const module = await loaded;
  for (const start of observers) start(module.auth);
  return module.auth;
}

export const auth = {
  async getSession() {
    if (!loaded && !hasAuthHint()) return null;
    return (await loadAuth()).getSession();
  },
  async signInWithGoogle(redirectTo) {
    return (await loadAuth()).signInWithGoogle(redirectTo);
  },
  async onAuthStateChange(callback) {
    let subscription;
    let active = true;
    const start = client => {
      if (!active || subscription) return;
      // Reserve the slot before awaiting the shared helper's async subscription.
      subscription = { unsubscribe() {} };
      Promise.resolve().then(() => client.onAuthStateChange(callback)).then(result => {
        subscription = result.data.subscription;
        if (!active) subscription.unsubscribe();
      }).catch(() => { subscription = null; });
    };
    const check = () => {
      if (loaded || hasAuthHint()) loadAuth().catch(() => {});
    };
    observers.add(start);
    const stopListening = onStoredSessionMayChange(check);
    check();
    return { data: { subscription: { unsubscribe() {
      active = false;
      observers.delete(start);
      stopListening();
      subscription?.unsubscribe();
    } } } };
  },
};
