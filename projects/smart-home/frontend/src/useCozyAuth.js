import { currentIdentity, refreshIdentity, signInToCommons, useCommonsIdentity } from './identity.js';

// The shared client only asks who is signed in. The session itself is an HttpOnly cookie, so there is no token.
const supabase = {
  auth: {
    async getSession() {
      const { user } = currentIdentity();
      return { data: { session: user && { user } }, error: null };
    },
  },
};

export function useCozyAuth() {
  const { status, user } = useCommonsIdentity();
  return { loading: status === 'loading', user, supabase, signIn: signInToCommons, refreshIdentity };
}
