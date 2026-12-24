import { getUrl } from '../api.js';

async function homeRequest(supabase, path, method = 'GET', payload) {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const token = data.session?.access_token;
  const response = await fetch(`${getUrl()}/smart-home${path}`, {
    method,
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body?.detail || `Home request failed (${response.status}).`);
    err.status = response.status;
    throw err;
  }
  return body;
}

export const fetchHomeState = (supabase) => homeRequest(supabase, '/state');
export const updateHomeProfile = (supabase, patch) => homeRequest(supabase, '/profile', 'PUT', patch);
export const rotateHomeToken = (supabase) => homeRequest(supabase, '/token', 'POST');
export const revokeHomeToken = (supabase) => homeRequest(supabase, '/token', 'DELETE');
