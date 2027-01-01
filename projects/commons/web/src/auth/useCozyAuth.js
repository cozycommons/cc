import { useEffect, useState } from 'react';
import { useSupabase } from '../contexts/SupabaseContext';
import { returnHere } from './googleSignIn.js';
import { followSession } from './sessionSync.js';

export function useCozyAuth() {
  const { supabase, auth } = useSupabase();
  const [state, setState] = useState({ loading: true, user: null });
  useEffect(() => followSession(supabase, (session) => setState({ loading: false, user: session?.user ?? null })), [supabase]);
  return { ...state, supabase, signIn: () => auth.signInWithGoogle(returnHere()) };
}
