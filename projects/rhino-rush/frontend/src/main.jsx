import React from 'react';
import { createRoot } from 'react-dom/client';
import { restoreScene, watchAccount } from './account.js';
import CousinGame from './CousinGame.jsx';
import './page.css';

// The game reads its scene from the address as it starts.
restoreScene();
watchAccount();
createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <CousinGame />
  </React.StrictMode>,
);
