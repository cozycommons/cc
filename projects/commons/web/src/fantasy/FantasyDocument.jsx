import React from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import Fantasy from './Fantasy.jsx';

const RouteAnalytics = React.lazy(() => import('../analytics/RouteAnalytics.jsx'));

// This document holds only Fantasy, so every other route is loaded from the server.
function LeaveFantasy({ reload }) {
  React.useEffect(() => { reload(); }, [reload]);
  return null;
}

const reloadPage = () => window.location.reload();

export default function FantasyDocument({ reload = reloadPage }) {
  return (
    <BrowserRouter>
      <React.Suspense fallback={null}><RouteAnalytics /></React.Suspense>
      <Routes>
        <Route path="/fantasy/*" element={<Fantasy />} />
        <Route path="*" element={<LeaveFantasy reload={reload} />} />
      </Routes>
    </BrowserRouter>
  );
}
