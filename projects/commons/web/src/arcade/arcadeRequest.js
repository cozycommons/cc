import { useCallback, useEffect } from 'react';
import { getUrl } from '../api';

export function useArcadeRequest(supabase, game) {
  const api = getUrl().replace(/\/+$/, '');
  return useCallback(async (path, method = 'GET', body, requestId) => {
    const { data } = await supabase.auth.getSession();
    if (!data?.session?.access_token) throw new Error(`Sign in with Cozy Commons to play ${game}.`);
    let resp;
    try {
      resp = await fetch(`${api}/arcade/${path}`, {
        method,
        headers: {
          Authorization: 'Bearer ' + data.session.access_token,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(requestId ? { 'X-Request-ID': requestId } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new Error('Could not reach Cozy Commons. Check your connection and try again.', { cause: error });
    }
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const { detail } = payload;
      const failure = new Error(typeof detail === 'string' ? detail : detail?.message || 'Request failed.');
      failure.status = resp.status;
      failure.code = detail?.code;
      throw failure;
    }
    return payload;
  }, [api, supabase, game]);
}

export function usePageTitle(title) {
  useEffect(() => {
    const before = document.title;
    document.title = `${title} · Cozy Arcade`;
    return () => { document.title = before; };
  }, [title]);
}
