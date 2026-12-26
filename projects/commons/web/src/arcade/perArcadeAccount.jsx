import React from 'react';
import { useAccountKey } from '../auth/sessionSync.js';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeSession } from './useArcadeSession.js';

// Gives a page its session, and starts it over when that account signs out or is replaced in any tab.
export function perArcadeAccount(Page) {
  return function ArcadeAccountPage(props) {
    const { supabase } = useSupabase();
    const session = useArcadeSession(supabase);
    const accountKey = useAccountKey(session?.user?.id);
    return <Page key={accountKey} {...props} session={session} />;
  };
}
