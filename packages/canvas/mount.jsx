import React from 'react';
import { createRoot } from 'react-dom/client';

/**
 * Zero-router Canvas bootstrap for Cozy Apps (and any Vite + React SPA).
 * - In dev or VITE_CANVAS_MODE=true:
 *   - `/__canvas` renders <CanvasHost /> with the app's declared flows.
 *   - `?__canvas_fixture=...` boots the isolated per-iframe fixture runtime, then calls renderApp().
 * - In normal production traffic: calls renderApp() immediately with zero canvas overhead.
 */
export async function mountWithCanvas({ root, renderApp, loadCanvas }) {
  if (typeof window !== 'undefined') {
    const isCanvasRoute = window.location.pathname === '/__canvas' || window.location.pathname === '/canvas';
    if (isCanvasRoute) {
      const [{ default: CanvasHost }, mod] = await Promise.all([
        import('./CanvasHost.jsx'),
        loadCanvas(),
      ]);
      const project = mod.default || mod.canvasProject || Object.values(mod).find((v) => v && Array.isArray(v.flows));
      const target = root || document.getElementById('root');
      if (target) {
        createRoot(target).render(<CanvasHost projects={project ? [project] : []} />);
      }
      return;
    }

    if (window.location.search.includes('__canvas_fixture=')) {
      const [{ initCanvasFrameRuntime }] = await Promise.all([
        import('./runtime.js'),
        loadCanvas(),
      ]);
      initCanvasFrameRuntime();
    }
  }

  renderApp();
}
