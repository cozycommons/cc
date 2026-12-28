import { getUrl } from '../api.js';

// The last home read, with the account and ETag it belongs to. The three only ever change together.
let cache = null;
let activeOwner = null;

export function resetHomeApiCache() {
  cache = null;
}

/** An error with `accountChanged` means the account on screen may no longer read this home, so the page must clear it. */
function requestError(message, status, accountChanged = false) {
  return Object.assign(new Error(message), { status, accountChanged });
}

async function homeRequest(supabase, path, method = 'GET', payload, { useEtag = false } = {}) {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const token = data.session?.access_token;
  const owner = data.session?.user?.id ?? null;
  if (owner !== activeOwner) {
    resetHomeApiCache();
    activeOwner = owner;
  }
  // Kept for this request, so a late 304 can only ever mean the state whose ETag it sent.
  const sent = useEtag && cache?.owner === owner ? cache : null;
  const headers = {
    'Content-Type': 'application/json',
    // The standalone app signs in with a cookie, so it names the account this page is showing.
    ...(token ? { Authorization: `Bearer ${token}` } : owner ? { 'X-Smart-Home-Account': owner } : {}),
    ...(sent ? { 'If-None-Match': sent.etag } : {}),
  };
  const response = await fetch(`${getUrl()}/smart-home${path}`, {
    method,
    cache: 'no-store',
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });

  if (response.status === 304 && sent) {
    if (owner !== activeOwner) throw requestError('Your account changed.', 304, true);
    return sent.state;
  }

  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const accountChanged = response.status === 401 || (response.status === 409 && body?.code === 'account_changed');
    if (accountChanged && owner === activeOwner) resetHomeApiCache();
    throw requestError(body?.detail || `Home request failed (${response.status}).`, response.status, accountChanged);
  }

  if (owner !== activeOwner) return body;
  const etag = useEtag ? response.headers?.get?.('etag') : null;
  cache = etag ? { owner, etag, state: body } : null;
  return body;
}

export const fetchHomeState = (supabase) => homeRequest(supabase, '/state', 'GET', undefined, { useEtag: true });
export const updateHomeProfile = (supabase, patch) => homeRequest(supabase, '/profile', 'PUT', patch);
export const rotateHomeToken = (supabase) => homeRequest(supabase, '/token', 'POST');
export const revokeHomeToken = (supabase) => homeRequest(supabase, '/token', 'DELETE');
