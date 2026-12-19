import React from 'react';
import CozyMascot from '../../../components/CozyMascot.jsx';
import '../../../components/SiteHeader.css';

export default function SinkPeek() {
  return (
    <span className="dv-sink-peek" data-testid="sink-peek" aria-hidden="true">
      <svg viewBox="0 0 32 23" width="64" height="46" shapeRendering="crispEdges">
        <svg width="32" height="32"><CozyMascot size={32} tone="light" animated /></svg>
      </svg>
    </span>
  );
}
