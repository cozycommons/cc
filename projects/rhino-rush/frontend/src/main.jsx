import React from 'react';
import { createRoot } from 'react-dom/client';
import { loadAccount, restoreScene } from './account.js';
import CousinGame from './CousinGame.jsx';
import './page.css';

// The game reads its scene from the address as it starts.
restoreScene();
void loadAccount();
createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <CousinGame />
  </React.StrictMode>,
);
