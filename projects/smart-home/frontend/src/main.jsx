import React, { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import SmartHomeApp from '@commons/smart-home/SmartHomeApp.jsx';
import './index.css';
import { restoreSignInLocation, startIdentity } from './identity.js';

const SmartHomeSimulator = lazy(() => import('@commons/smart-home/SmartHomeSimulator.jsx'));

// Both shared pages register the page agent's WebMCP tools, so this entry does not.
function To({ path }) {
  const { search, hash } = useLocation();
  return <Navigate replace to={path + search + hash} />;
}

restoreSignInLocation();
startIdentity();
createRoot(document.getElementById('root')).render(
  <BrowserRouter>
    <Suspense fallback={<p role="status">Opening simulator…</p>}>
      <Routes>
        <Route path="/smart-home" element={<SmartHomeApp />} />
        <Route path="/smart-home/simulator" element={<SmartHomeSimulator />} />
        <Route path="/simulator" element={<To path="/smart-home/simulator" />} />
        <Route path="*" element={<To path="/smart-home" />} />
      </Routes>
    </Suspense>
  </BrowserRouter>,
);
