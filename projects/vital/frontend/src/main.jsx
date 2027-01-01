import React from 'react';
import { createRoot } from 'react-dom/client';
import { mountWithCanvas } from '@cozy/canvas/mount';
import VitalApp from './VitalApp.jsx';
import { registerVitalTools } from './webmcp.js';
import './vital.css';

const root = document.getElementById('root');
void mountWithCanvas({
  root,
  loadCanvas: () => import('./vital.canvas.js'),
  renderApp: () => {
    const unregister = registerVitalTools();
    if (import.meta.hot) import.meta.hot.dispose(unregister);
    createRoot(root).render(<VitalApp />);
  },
});
