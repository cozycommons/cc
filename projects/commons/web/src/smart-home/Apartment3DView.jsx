import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import FloorPlanOverlay from './FloorPlanOverlay';

const Apartment3DView = React.forwardRef(function Apartment3DView(
  {
    layout,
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
  const propsRef = useRef({ layout, devices, roomSummary, summary, layer, selectedId });
  const callbacksRef = useRef({ onSelect, onToggle });

  const [webglReady, setWebglReady] = useState(false);
  const [fallback2D, setFallback2D] = useState(false);
  const [hovered, setHovered] = useState(null);
  const [roomLabels, setRoomLabels] = useState([]);

  propsRef.current = { layout, devices, roomSummary, summary, layer, selectedId };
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
  }, []);

  useEffect(() => {
    engineRef.current?.update({ layout, devices, roomSummary, summary, layer, selectedId });
  }, [layout, devices, roomSummary, summary, layer, selectedId]);

  if (fallback2D) {
    return (
      <FloorPlanOverlay
        layout={layout}
        devices={devices}
        roomSummary={roomSummary}
        layer={layer}
        selectedId={selectedId}
        onSelect={onSelect}
        editing={false}
      />
    );
  }

  const hoveredDevice = hovered ? devices.find((d) => d.entity_id === hovered.entityId) : null;

  return (
    <div className="sh-3d-stage">
      <div
        ref={containerRef}
        className="sh-3d-canvas"
        role="img"
        aria-label="Interactive 3D apartment dollhouse. Drag to orbit, scroll to zoom, click a device to inspect."
      />
      {!webglReady && (
        <div className="sh-3d-loading" role="status">
          Building 3D apartment…
        </div>
      )}
      {webglReady && roomLabels.map((lbl) => (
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
          style={{ left: `${Math.min(hovered.x + 14, 720)}px`, top: `${Math.max(hovered.y - 34, 12)}px` }}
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
