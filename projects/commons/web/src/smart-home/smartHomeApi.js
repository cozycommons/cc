import { getUrl } from '../api.js';

let cachedEtag = null;
let cachedState = null;
let cachedOwner = null;

export function resetHomeApiCache() {
  cachedEtag = null;
  cachedState = null;
}

async function homeRequest(supabase, path, method = 'GET', payload, { useEtag = false } = {}) {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const token = data.session?.access_token;
  const owner = data.session?.user?.id ?? null;
  if (owner !== cachedOwner) {
    resetHomeApiCache();
    cachedOwner = owner;
  }
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(useEtag && cachedEtag ? { 'If-None-Match': cachedEtag } : {}),
  };
  const response = await fetch(`${getUrl()}/smart-home${path}`, {
    method,
    cache: 'no-store',
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });

  if (response.status === 304 && cachedState) {
    return cachedState;
  }

  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body?.detail || `Home request failed (${response.status}).`);
    err.status = response.status;
    throw err;
  }

  if (owner !== cachedOwner) return body;
  if (useEtag) {
    const etag = response.headers?.get?.('etag') || response.headers?.get?.('ETag') || null;
    if (etag) cachedEtag = etag;
    cachedState = body;
  } else {
    cachedEtag = null;
  }
  return body;
}

export const fetchHomeState = (supabase) => homeRequest(supabase, '/state', 'GET', undefined, { useEtag: true });
export const updateHomeProfile = (supabase, patch) => homeRequest(supabase, '/profile', 'PUT', patch);
export const rotateHomeToken = (supabase) => homeRequest(supabase, '/token', 'POST');
export const revokeHomeToken = (supabase) => homeRequest(supabase, '/token', 'DELETE');
