import React, { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';

const SHARE_CODE_RE = /^[A-Za-z0-9_-]{8,32}$/;
const GAME_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function buildPlayerShareUrl(code, { playerOrigin, apiUrl, room, token } = {}) {
  const base = (playerOrigin || apiUrl || '').replace(/\/+$/, '');
  const query = room && ROOM_RE.test(room) ? `?room=${encodeURIComponent(room)}` : '';
  const hash = token ? `#profile=${encodeURIComponent(token)}` : '';
  return `${base}/arcade/s/${encodeURIComponent(code)}/${query}${hash}`;
}

export default function ArcadeShareBridge({ navigateTo = (url) => window.location.replace(url) }) {
  const { code = '' } = useParams();
  const [search] = useSearchParams();
  const { supabase } = useSupabase();
  const [status, setStatus] = useState('Connecting your Cozy Commons profile…');
  const [fallbackUrl, setFallbackUrl] = useState('');

  const validCode = SHARE_CODE_RE.test(code);
  const rawGame = search.get('game') || 'halo-ce';
  const game = GAME_ID_RE.test(rawGame) ? rawGame : 'halo-ce';
  const room = search.get('room') || '';

  useEffect(() => {
    if (!validCode) {
      setStatus('This Arcade share link is invalid.');
      return;
    }
    let cancelled = false;
    const api = getUrl().replace(/\/+$/, '');
    const playerOrigin = (import.meta.env.VITE_ARCADE_PLAYER_ORIGIN || '').replace(/\/+$/, '');
    const guestUrl = buildPlayerShareUrl(code, { playerOrigin, apiUrl: api, room });
    setFallbackUrl(guestUrl);

    async function launch() {
      let token = '';
      try {
        const { data } = await supabase.auth.getSession();
        const accessToken = data?.session?.access_token;
        if (accessToken) {
          const res = await fetch(`${api}/arcade/web-profiles/${encodeURIComponent(game)}/token`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (res.ok) {
            const payload = await res.json();
            if (typeof payload?.token === 'string' && payload.token.startsWith('wp.')) {
              token = payload.token;
            }
          }
        }
      } catch {
        // Fall through cleanly as guest if profile token minting is unavailable.
      }
      if (cancelled) return;
      const target = buildPlayerShareUrl(code, { playerOrigin, apiUrl: api, room, token });
      setFallbackUrl(target);
      setStatus(token ? 'Signed in — launching game…' : 'Launching game…');
      navigateTo(target);
    }

    launch();
    return () => { cancelled = true; };
  }, [code, validCode, game, room, supabase, navigateTo]);

  return (
    <main
      style={{
        minHeight: '100svh',
        margin: 0,
        display: 'grid',
        placeItems: 'center',
        padding: '24px',
        background: 'radial-gradient(ellipse at 65% 10%, #153853, transparent 65%), linear-gradient(135deg, #0b1626, #080f1d 70%)',
        color: '#eff7ff',
        fontFamily: '"Segoe UI", system-ui, -apple-system, sans-serif',
      }}
    >
      <div
        style={{
          maxWidth: '420px',
          width: '100%',
          padding: '24px 26px',
          borderRadius: '16px',
          border: '1px solid rgba(136, 189, 235, 0.25)',
          background: 'rgba(13, 25, 42, 0.88)',
          boxShadow: '0 18px 48px rgba(0, 5, 14, 0.6)',
          textAlign: 'center',
        }}
      >
        <p style={{ margin: '0 0 8px', fontSize: '11px', letterSpacing: '0.2em', textTransform: 'uppercase', color: '#ffcf70', fontWeight: 700 }}>
          Cozy Commons Arcade
        </p>
        <p role="status" style={{ margin: '0 0 14px', fontSize: '15px', color: '#dbeaf7' }}>
          {status}
        </p>
        {validCode && fallbackUrl && (
          <a
            href={fallbackUrl}
            style={{
              display: 'inline-block',
              padding: '9px 16px',
              borderRadius: '10px',
              background: 'linear-gradient(#87edff, #4bdbfa)',
              color: '#041f2e',
              fontWeight: 650,
              fontSize: '14px',
              textDecoration: 'none',
            }}
          >
            Continue to game
          </a>
        )}
      </div>
    </main>
  );
}
