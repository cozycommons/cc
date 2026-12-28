import React from 'react';
import { recoverChunkLoad, reloadFresh } from './chunkRecovery.js';
import { errorClassOf, makeIncident } from './perf/incident.js';
import { sender } from './perf/perfClient.js';
import IncidentStamp from './perf/IncidentStamp.jsx';

const WHY = {
  chunk_load: 'A part of this page did not download.',
  offline: 'This device is offline.',
  network: 'The network dropped a request.',
};

export default class ChunkErrorBoundary extends React.Component {
  state = { failed: false, incident: null };
  static getDerivedStateFromError(error) {
    const found = errorClassOf(error);
    return { failed: true, incident: makeIncident('chunk', found === 'unknown' ? 'js_error' : found) };
  }
  componentDidCatch(error) {
    // First, because the recovery may reload the page. What was not sent by then is kept for the next one.
    if (this.state.incident) {
      const { code, trace, errorClass } = this.state.incident;
      sender.emit({ trace, stage: 'chunk', status: 'error', error_class: errorClass, photo_code: code, surface: 'commons' });
    }
    // Someone may be reading or copying the code, so this screen never goes away by itself later on.
    recoverChunkLoad(error, { fullPage: false });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const { incident } = this.state;
    const custom = this.props.renderIncident?.(incident);
    if (custom) return custom;
    return (
      <div role="alert" style={{ padding: '2rem 1rem', textAlign: 'center', fontFamily: 'system-ui, sans-serif' }}>
        <p style={{ marginBottom: '0.75rem' }}>This page couldn’t load. Please try again later.</p>
        <button
          type="button"
          onClick={() => { void reloadFresh(); }}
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
        <p style={{ marginTop: '1rem' }}><IncidentStamp code={incident.code} at={incident.at} /></p>
        <p style={{ marginTop: '0.35rem', fontSize: '0.8125rem' }}>{WHY[incident.errorClass] || 'This page hit an error.'} ({incident.errorClass})</p>
      </div>
    );
  }
}
