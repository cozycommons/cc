import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import StudioControls from '@cozy/apartment-3d/StudioControls.jsx';
import FloorPlanOverlay from './FloorPlanOverlay';

const Apartment3DView = React.forwardRef(function Apartment3DView(
  {
    layout,
    cooking,
    onBack,
    devices,
    roomSummary,
    summary,
    layer,
    selectedId,
    canToggle,
    onSelect,
    onToggle,
  },
  ref,
) {
  const containerRef = useRef(null);
  const engineRef = useRef(null);
  const propsRef = useRef({ layout, cooking, devices, roomSummary, summary, layer, selectedId });
  const callbacksRef = useRef({ onSelect, onToggle });

  const [webglReady, setWebglReady] = useState(false);
  const [fallback2D, setFallback2D] = useState(false);
  const [lost, setLost] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [hovered, setHovered] = useState(null);
  const [roomLabels, setRoomLabels] = useState([]);

  propsRef.current = { layout, cooking, devices, roomSummary, summary, layer, selectedId };
  callbacksRef.current = { onSelect, onToggle };

  useImperativeHandle(ref, () => ({
    setCameraPreset(preset) {
      engineRef.current?.setCameraPreset(preset);
    },
    focusDevice(entityId) {
      engineRef.current?.focusDevice(entityId);
    },
  }), []);

  useEffect(() => {
    let active = true;
    const target = containerRef.current;
    if (!target || typeof WebGLRenderingContext === 'undefined') {
      setFallback2D(true);
      return undefined;
    }

    let instance = null;
    import('./apartment3DScene.js')
      .then(({ mountApartment3D }) => {
        if (!active || !target) return;
        instance = mountApartment3D(target, propsRef.current, {
          onSelect: (id) => callbacksRef.current.onSelect?.(id),
          onToggle: (id) => callbacksRef.current.onToggle?.(id),
          onHover: (hit) => setHovered(hit),
          onContextLost: () => { setLost(true); setHovered(null); },
          onContextRestored: () => setLost(false),
          onRoomLabels: (labels) => setRoomLabels(labels),
        });
        engineRef.current = instance;
        setWebglReady(true);
      })
      .catch(() => {
        if (active) setFallback2D(true);
      });

    return () => {
      active = false;
      engineRef.current = null;
      instance?.dispose();
    };
  }, [attempt]);

  useEffect(() => {
    engineRef.current?.update({ layout, cooking, devices, roomSummary, summary, layer, selectedId });
  }, [layout, cooking, devices, roomSummary, summary, layer, selectedId]);

  function retry() {
    setLost(false);
    setFallback2D(false);
    setWebglReady(false);
    setRoomLabels([]);
    setAttempt((n) => n + 1);
  }

  if (fallback2D) {
    return (
      <>
        <div role="status" className="sh-3d-fallback">
          3D unavailable
          <Button variant="ghost" size="sm" onClick={retry}>Retry 3D</Button>
        </div>
        <FloorPlanOverlay
          layout={layout}
          devices={devices}
          roomSummary={roomSummary}
          layer={layer}
          selectedId={selectedId}
          onSelect={onSelect}
          editing={false}
        />
      </>
    );
  }

  const hoveredDevice = hovered ? devices.find((d) => d.entity_id === hovered.entityId) : null;

  return (
    <div className="sh-3d-stage">
      <div
        ref={containerRef}
        className="sh-3d-canvas"
        role="region"
        tabIndex={0}
        aria-label="Interactive 3D apartment dollhouse. Drag or use arrows to orbit, scroll or use plus and minus to zoom, press F to fit."
      />
      {webglReady && (
        <StudioControls Button={Button} engine={engineRef} rooms={layout?.rooms ?? []} hidden={lost}
          onFocus={devices.some((device) => device.entity_id === selectedId)
            ? () => engineRef.current?.focusDevice(selectedId) : null} />
      )}
      {lost && (
        <div role="status" className="sh-3d-fallback">
          3D rendering was interrupted.
          <Button size="sm" onClick={retry}>Retry</Button>
          <Button variant="ghost" size="sm" onClick={onBack}>2D plan</Button>
        </div>
      )}
      {!webglReady && (
        <div className="sh-3d-loading" role="status">
          Building 3D apartment…
        </div>
      )}
      {webglReady && !lost && roomLabels.map((lbl) => (
        <div
          key={lbl.id}
          className={`sh-3d-room-tag ${lbl.leak ? 'is-leak' : ''}`}
          style={{ left: `${lbl.x}px`, top: `${lbl.y}px` }}
        >
          <span>{lbl.name}</span>
          {lbl.tempF != null && <strong className="commons-tabular">{lbl.tempF}°</strong>}
        </div>
      ))}
      {hoveredDevice && hovered && (
        <div
          className="sh-3d-tooltip"
          style={{ left: `${Math.max(8, Math.min(hovered.x + 14, (containerRef.current?.clientWidth ?? 0) - 208))}px`, top: `${Math.max(8, Math.min(hovered.y - 34, (containerRef.current?.clientHeight ?? 0) - 100))}px` }}
        >
          <strong>{hoveredDevice.name}</strong>
          <span className="sh-3d-tooltip-state">{hoveredDevice.state}</span>
          {canToggle && <span className="sh-3d-tooltip-hint">Double-click to toggle</span>}
        </div>
      )}
    </div>
  );
});

export default Apartment3DView;
