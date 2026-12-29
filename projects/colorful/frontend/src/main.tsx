import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { registerColorfulWebMcp } from './webmcp.ts';
import './styles.css';

registerColorfulWebMcp();

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
