import React from 'react';
import ReactDOM from 'react-dom/client';
import '@cozy/design-system/commons/tokens.css';
import '../index.css';
import ChunkErrorBoundary from '../ChunkErrorBoundary.jsx';
import { installChunkRecovery } from '../chunkRecovery.js';
import FantasyDocument from './FantasyDocument.jsx';

installChunkRecovery();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ChunkErrorBoundary><FantasyDocument /></ChunkErrorBoundary>
  </React.StrictMode>,
);
