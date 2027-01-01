import React from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { optionalImport } from '../optionalImport.js';
import Fantasy from './Fantasy.jsx';

// Counting visits must never take a page down.
const RouteAnalytics = React.lazy(() => optionalImport(() => import('../analytics/RouteAnalytics.jsx')).catch(() => ({ default: () => null })));

// nginx decodes the path and merges slashes before choosing this document, so /fantasy%2F1-2 and
// //fantasy arrive here although the router does not match them. Give those their plain address.
function fantasyPath(pathname) {
  try {
    const path = `/${decodeURIComponent(pathname).split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;
    if (/^\/fantasy(\/|$)/i.test(path)) return path;
  } catch { /* Malformed escapes have no plain address. */ }
  return '/fantasy';
}

// This document holds only Fantasy, so every other route is loaded from the server. The address it was
// loaded from would only return this document again, so that one is corrected instead of reloaded.
function OutsideFantasy({ loadedPath, reload }) {
  const { pathname, search, hash } = useLocation();
  const leaving = pathname !== loadedPath;
  React.useEffect(() => { if (leaving) reload(); }, [leaving, reload]);
  return leaving ? null : <Navigate replace to={`${fantasyPath(pathname)}${search}${hash}`} />;
}

const reloadPage = () => window.location.reload();

export default function FantasyDocument({ reload = reloadPage }) {
  const [loadedPath] = React.useState(() => window.location.pathname);
  return (
    <BrowserRouter>
      <React.Suspense fallback={null}><RouteAnalytics /></React.Suspense>
      <Routes>
        <Route path="/fantasy/*" element={<Fantasy />} />
        <Route path="*" element={<OutsideFantasy loadedPath={loadedPath} reload={reload} />} />
      </Routes>
    </BrowserRouter>
  );
}
