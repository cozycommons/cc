import { useEffect, useState } from 'react';
import { followSession } from '../auth/sessionSync.js';

// undefined while loading, null for guests. A Dice guest's anonymous session is not a Commons account.
export function useArcadeSession(supabase) {
  const [session, setSession] = useState(undefined);
  useEffect(() => {
    if (!supabase) { setSession(null); return undefined; }
    return followSession(supabase, (value) => setSession(value && !value.user?.is_anonymous ? value : null));
  }, [supabase]);
  return session;
}
