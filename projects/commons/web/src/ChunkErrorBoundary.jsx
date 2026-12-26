import React from 'react';
import { recoverChunkLoad } from './chunkRecovery.js';

export default class ChunkErrorBoundary extends React.Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error) { recoverChunkLoad(error); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" style={{ padding: '2rem 1rem', textAlign: 'center', fontFamily: 'system-ui, sans-serif' }}>
        <p style={{ marginBottom: '0.75rem' }}>This page couldn’t load. Please try again later.</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: '0.5rem 1rem',
            borderRadius: '0.5rem',
            border: '1px solid currentColor',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            font: 'inherit',
          }}
        >
          Reload page
        </button>
      </div>
    );
  }
}
