import { useEffect, useState } from 'react';

// undefined while loading, null for guests. A Dice guest's anonymous session is not a Commons account.
export function useArcadeSession(supabase) {
  const [session, setSession] = useState(undefined);
  useEffect(() => {
    if (!supabase) { setSession(null); return undefined; }
    let live = true;
    const accept = (value) => { if (live) setSession(value && !value.user?.is_anonymous ? value : null); };
    supabase.auth.getSession().then(({ data }) => accept(data?.session)).catch(() => accept(null));
    const { data } = supabase.auth.onAuthStateChange((_event, value) => accept(value));
    return () => { live = false; data?.subscription?.unsubscribe?.(); };
  }, [supabase]);
  return session;
}
