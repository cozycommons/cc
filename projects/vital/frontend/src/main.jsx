import React from 'react';
import { createRoot } from 'react-dom/client';
import VitalApp from './VitalApp.jsx';
import { registerVitalTools } from './webmcp.js';
import './vital.css';

const unregister = registerVitalTools();
if (import.meta.hot) import.meta.hot.dispose(unregister);
createRoot(document.getElementById('root')).render(<VitalApp />);
