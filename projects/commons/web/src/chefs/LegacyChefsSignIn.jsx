import React, { useEffect, useRef, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import { auth } from '../supabase.js';
import { returnHere } from '../auth/googleSignIn.js';

const origin = 'https://chefs.cozycommons.dev';
const key = 'chefs.sign-in-return';

export function chefsDestination(path) {
  try {
    const url = new URL(path || '/', origin);
    if (url.origin === origin && !url.username && !url.password && /^\/(?:chefs(?:\/(?:roast|sousvide|science))?\/?|)$/.test(url.pathname)) return url.href;
  } catch { /* malformed return path */ }
  return origin;
}

export default function LegacyChefsSignIn() {
  const started = useRef(false);
  const [error, setError] = useState('');
  const target = chefsDestination(new URLSearchParams(window.location.search).get('path'));
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    try {
      if (sessionStorage.getItem(key) === target) {
        sessionStorage.removeItem(key);
        auth.getSession().then(() => location.replace(target), () => setError('Could not finish sign-in.'));
        return;
      }
      sessionStorage.setItem(key, target);
      auth.signInWithGoogle(returnHere()).catch(() => {
        sessionStorage.removeItem(key);
        setError('Could not start sign-in.');
      });
    } catch { setError('Could not start sign-in.'); }
  }, [target]);
  return <><SiteHeader /><main>{error && <p role="alert">{error}</p>}<a href={target}>Return to Cozy Chefs</a></main></>;
}
