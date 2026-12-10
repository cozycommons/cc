import React, { useMemo, useState } from 'react';
import { JSONUIProvider, Renderer } from '@json-render/react';
import { registry, RenderFailureContext } from './registry.jsx';
import RenderBoundary from './RenderBoundary.jsx';
import { validateSpec } from './validate.js';

const handlers = {};

function IsolatedRenderer({ spec, fallback }) {
  const [failed, setFailed] = useState(false);
  const showFallback = React.useCallback(() => setFailed(true), []);
  if (failed) return fallback;

  // Renderer catches errors inside registered components before the outer boundary.
  return <RenderFailureContext.Provider value={showFallback}>
    <div className="cozy-spec">
      <JSONUIProvider registry={registry} handlers={handlers}>
        <Renderer spec={spec} registry={registry} />
      </JSONUIProvider>
    </div>
  </RenderFailureContext.Provider>;
}

function rendererSpec({ root, elements }) {
  // Renderer 0.23.2 stores element signatures in ordinary objects.
  const key = id => `cozy:${id}`;
  return {
    root: key(root),
    elements: Object.fromEntries(Object.entries(elements).map(([id, element]) =>
      [key(id), { ...element, children: element.children.map(key) }])),
  };
}

export default function CozyView({ spec, raw = spec, fallback = null }) {
  const view = useMemo(() => {
    const result = validateSpec(raw);
    return result.ok ? { spec: rendererSpec(result.spec), key: JSON.stringify(result.spec) } : null;
  }, [raw]);
  if (!view) return fallback;

  return <RenderBoundary key={view.key} fallback={fallback}>
    <IsolatedRenderer spec={view.spec} fallback={fallback} />
  </RenderBoundary>;
}
