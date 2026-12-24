import React, { useRef, useState } from 'react';

const VB_W = 100;
const VB_H = 62;

function pinColor(device) {
  if (device.category === 'leak') return device.state === 'wet' ? '#c9342b' : '#2e7d57';
  if (device.category === 'climate') {
    if (device.state === 'heating') return '#d45d2a';
    if (device.state === 'cooling') return '#2b7bb9';
    return '#7b7268';
  }
  if (device.category === 'light' || device.category === 'plug') {
    if (device.state === 'on') {
      const kelvin = device.attributes?.kelvin ?? 3000;
      return kelvin <= 2800 ? '#e39a3b' : '#eab64d';
    }
    return '#8f867b';
  }
  if (device.category === 'vacuum') return device.state === 'cleaning' ? '#2c7a7b' : '#6f665d';
  if (device.category === 'air_quality') return device.state === 'alert' ? '#c9342b' : '#3a7d7c';
  if (device.category === 'window') return device.state === 'open' ? '#d4822a' : '#6f665d';
  if (device.category === 'presence') return device.state === 'occupied' ? '#4a6fa5' : '#8f867b';
  return '#5c534a';
}

function pinGlyph(device) {
  switch (device.category) {
    case 'light': return 'L';
    case 'plug': return 'P';
    case 'climate': return 'T';
    case 'leak': return 'W';
    case 'air_quality': return 'A';
    case 'vacuum': return 'V';
    case 'window': return 'D';
    case 'presence': return 'M';
    case 'media': return 'S';
    default: return '•';
  }
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export default function FloorPlanOverlay({
  layout,
  devices,
  selectedId,
  onSelect,
  editing,
  onMovePin,
  onMoveRoom,
  onResizeRoom,
  selectedRoomId,
  onSelectRoom,
}) {
  const svgRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const rooms = layout?.rooms ?? [];

  function pointerToPct(event) {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const xPct = clamp(((event.clientX - rect.left) / rect.width) * 100, 1, 99);
    const yPct = clamp(((event.clientY - rect.top) / rect.height) * 100, 1, 99);
    return { xPct, yPct };
  }

  function handlePointerMove(event) {
    if (!drag || !editing) return;
    const pos = pointerToPct(event);
    if (!pos) return;
    if (drag.kind === 'pin') {
      onMovePin?.(drag.id, Math.round(pos.xPct * 2) / 2, Math.round(pos.yPct * 2) / 2);
    } else if (drag.kind === 'room-move') {
      const dx = pos.xPct - drag.startX;
      const dy = pos.yPct - drag.startY;
      onMoveRoom?.(
        drag.id,
        clamp(Math.round(drag.origX + dx), 0, 100 - drag.origW),
        clamp(Math.round(drag.origY + dy), 0, 100 - drag.origH),
      );
    } else if (drag.kind === 'room-resize') {
      const dx = pos.xPct - drag.startX;
      const dy = pos.yPct - drag.startY;
      onResizeRoom?.(
        drag.id,
        clamp(Math.round(drag.origW + dx), 8, 100 - drag.origX),
        clamp(Math.round(drag.origH + dy), 10, 100 - drag.origY),
      );
    }
  }

  function handlePointerUp() {
    if (drag) setDrag(null);
  }

  return (
    <div className="home-plan-wrap">
      <svg
        ref={svgRef}
        className={`home-plan-svg ${editing ? 'is-editing' : ''}`}
        viewBox={`0 0 ${VB_W} ${VB_H}`}
        role="img"
        aria-label="Apartment layout and devices"
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
      >
        {editing && (
          <defs>
            <pattern id="home-edit-grid" width="5" height="5" patternUnits="userSpaceOnUse">
              <path d="M 5 0 L 0 0 0 5" fill="none" stroke="#dfd5c4" strokeWidth="0.2" />
            </pattern>
          </defs>
        )}
        {editing && <rect x="0" y="0" width={VB_W} height={VB_H} fill="url(#home-edit-grid)" />}

        <g className="home-rooms">
          {rooms.map((room) => {
            const rx = (room.x / 100) * VB_W;
            const ry = (room.y / 100) * VB_H;
            const rw = (room.w / 100) * VB_W;
            const rh = (room.h / 100) * VB_H;
            const isSel = editing && room.id === selectedRoomId;
            return (
              <g key={room.id}>
                <rect
                  x={rx}
                  y={ry}
                  width={rw}
                  height={rh}
                  rx={0.8}
                  className={`home-room-rect ${isSel ? 'is-selected' : ''}`}
                  onPointerDown={(e) => {
                    if (!editing) return;
                    e.stopPropagation();
                    onSelectRoom?.(room.id);
                    const pos = pointerToPct(e);
                    if (pos) {
                      setDrag({
                        kind: 'room-move',
                        id: room.id,
                        startX: pos.xPct,
                        startY: pos.yPct,
                        origX: room.x,
                        origY: room.y,
                        origW: room.w,
                        origH: room.h,
                      });
                    }
                  }}
                />
                <text x={rx + 1.6} y={ry + 3.4} className="home-room-label">
                  {room.name}
                </text>
                {editing && (
                  <rect
                    x={rx + rw - 2.4}
                    y={ry + rh - 2.4}
                    width={2.4}
                    height={2.4}
                    className="home-room-handle"
                    aria-label={`Resize ${room.name}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onSelectRoom?.(room.id);
                      const pos = pointerToPct(e);
                      if (pos) {
                        setDrag({
                          kind: 'room-resize',
                          id: room.id,
                          startX: pos.xPct,
                          startY: pos.yPct,
                          origX: room.x,
                          origY: room.y,
                          origW: room.w,
                          origH: room.h,
                        });
                      }
                    }}
                  />
                )}
              </g>
            );
          })}
        </g>

        <g className="home-pins">
          {devices.map((dev) => {
            const cx = (dev.x_pct / 100) * VB_W;
            const cy = (dev.y_pct / 100) * VB_H;
            const fill = pinColor(dev);
            const selected = dev.entity_id === selectedId;
            const isGlowing = (dev.category === 'light' || dev.category === 'plug') && dev.state === 'on';
            const isAlert = (dev.category === 'leak' && dev.state === 'wet') || dev.state === 'alert';
            const r = selected ? 2.4 : 2.0;
            return (
              <g
                key={dev.entity_id}
                transform={`translate(${cx} ${cy})`}
                className={`home-pin ${selected ? 'is-selected' : ''} ${editing ? 'is-draggable' : ''}`}
                role="button"
                tabIndex={0}
                aria-label={`${dev.name}: ${dev.state} (${dev.hardware_status})`}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onSelect(dev.entity_id);
                  if (editing) {
                    setDrag({ kind: 'pin', id: dev.entity_id });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(dev.entity_id);
                  }
                }}
              >
                {(isGlowing || isAlert) && (
                  <circle r={r * 1.85} fill={fill} opacity={isAlert ? 0.35 : 0.22} />
                )}
                <circle
                  r={r}
                  fill={fill}
                  stroke={dev.hardware_status === 'live' ? '#1f1a16' : '#fbf8f2'}
                  strokeWidth={selected ? 0.55 : 0.35}
                />
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={1.85}
                  fill="#ffffff"
                  fontWeight="700"
                >
                  {pinGlyph(dev)}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
