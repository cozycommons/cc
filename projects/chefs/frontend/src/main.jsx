import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import { mountWithCanvas } from '@cozy/canvas/mount';
import { measureApp } from '@commons/analytics/measureApp.js';
import { registerPageAgent } from '@commons/components/ui/agent.js';
import './index.css';
import { restoreLegacyPreferences } from './legacy.js';
import { initializeIdentity, restoreSignInLocation } from './identity.js';

const visits = measureApp('chefs');
function PageViews() {
  const { key, pathname } = useLocation();
  useEffect(() => visits.viewed(`${key}:${pathname}`), [key, pathname]);
  return null;
}

const root = document.getElementById('root');
void mountWithCanvas({
  root,
  loadCanvas: () => import('./chefs.canvas.js'),
  async renderApp() {
    restoreSignInLocation();
    const identity = await initializeIdentity();
    await restoreLegacyPreferences(identity);
    const { default: ChefsRoutes } = await import('@commons/chefs/ChefsRoutes.jsx');
    const unregister = document.modelContext ? registerPageAgent({ allow: ({ confirm }) => !confirm || window.confirm(confirm) }) : () => {};
    if (import.meta.hot) import.meta.hot.dispose(unregister);
    createRoot(root).render(<BrowserRouter><PageViews /><Routes>
      <Route path="*" element={<ChefsRoutes />} />
      <Route path="/chefs/*" element={<ChefsRoutes />} />
    </Routes></BrowserRouter>);
  },
});
