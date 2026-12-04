import React, { Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { lazyWithRecovery } from '../lazyWithRecovery.js';
import ChefsHome from './ChefsHome.jsx';

// Every /chefs page behind one lazy entry, so new techniques don't grow the
// app's initial bundle (scripts/check-bundle-size.js).
const RoastApp = lazyWithRecovery(() => import('./RoastApp.jsx'));

export default function ChefsRoutes() {
  return (
    <Routes>
      <Route index element={<ChefsHome />} />
      <Route path="roast" element={<Suspense fallback={null}><RoastApp /></Suspense>} />
    </Routes>
  );
}
