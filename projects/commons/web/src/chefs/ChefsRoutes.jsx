import React, { Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { lazyWithRecovery } from '../lazyWithRecovery.js';
import ChefsHome from './ChefsHome.jsx';

// Every /chefs page behind one lazy entry, so new techniques don't grow the
// app's initial bundle (scripts/check-bundle-size.js).
const Science = lazyWithRecovery(() => import('./Science.jsx'));
const RoastApp = lazyWithRecovery(() => import('./RoastApp.jsx'));
const FrozenApp = lazyWithRecovery(() => import('./FrozenApp.jsx'));
const FishApp = lazyWithRecovery(() => import('./FishApp.jsx'));
const SousVideApp = lazyWithRecovery(() => import('../sousvide/SousVideApp.jsx'));

export default function ChefsRoutes() {
  return (
    <Routes>
      <Route path="science" element={<Suspense fallback={null}><Science /></Suspense>} />
      <Route index element={<ChefsHome />} />
      <Route path="sousvide" element={<Suspense fallback={null}><SousVideApp /></Suspense>} />
      <Route path="roast" element={<Suspense fallback={null}><RoastApp /></Suspense>} />
      <Route path="frozen" element={<Suspense fallback={null}><FrozenApp /></Suspense>} />
      <Route path="fish" element={<Suspense fallback={null}><FishApp /></Suspense>} />
    </Routes>
  );
}
