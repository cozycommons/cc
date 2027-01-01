import React, { useEffect } from 'react';

const origin = 'https://chefs.cozycommons.dev';

export function chefsDestination(path) {
  try {
    const url = new URL(path || '/', origin);
    if (url.origin === origin && !url.username && !url.password && /^\/(?:chefs(?:\/(?:roast|sousvide|science))?\/?|)$/.test(url.pathname)) return url.href;
  } catch { /* malformed return path */ }
  return origin;
}

// Cozy Chefs signs in on its own site now. This keeps older links working without opening a Commons session.
export default function LegacyChefsSignIn() {
  const target = chefsDestination(new URLSearchParams(window.location.search).get('path'));
  useEffect(() => { window.location.replace(target); }, [target]);
  return <main><a href={target}>Open Cozy Chefs</a></main>;
}
