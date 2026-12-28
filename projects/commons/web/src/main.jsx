import React from 'react'
import ReactDOM from 'react-dom/client'
import '@cozy/design-system/commons/tokens.css'
import './index.css'
import App from './App.jsx'
import {KidsOpening} from './KidsOpening.jsx'
import {isKids} from './kidsRetry.js'
import ChunkErrorBoundary from './ChunkErrorBoundary.jsx'
import { installChunkRecovery } from './chunkRecovery.js'

installChunkRecovery()

async function boot() {
  if (window.location.pathname === '/chefs-compat') {
    const { startLegacyBridge } = await import('./chefs/legacyBridge.js');
    startLegacyBridge();
    return;
  }
  if (window.location.search.includes('__canvas_fixture=')) {
    const [{ initCanvasFrameRuntime }] = await Promise.all([
      import('@cozy/canvas/runtime.js'),
      import('./dice/dice.canvas.js'),
    ])
    initCanvasFrameRuntime()
  }

  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <ChunkErrorBoundary renderIncident={incident => isKids(location.pathname) ? <KidsOpening incident={incident} /> : null}><App /></ChunkErrorBoundary>
    </React.StrictMode>,
  )
}

boot()
