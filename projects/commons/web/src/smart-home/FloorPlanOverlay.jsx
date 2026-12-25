import React, { useRef, useState } from 'react';

const VB_W = 100;
const VB_H = 62;

const LAYER_CATEGORIES = {
  all: null,
  climate: new Set(['climate', 'window', 'presence']),
  lighting: new Set(['light', 'plug', 'media']),
  air: new Set(['air_quality', 'leak', 'vacuum']),
  cutover: null,
};

function matchesLayer(device, layer) {
  const allowed = LAYER_CATEGORIES[layer];
  if (!allowed) return true;
  return allowed.has(device.category);
}

function pinTone(device, layer) {
  if (layer === 'cutover') {
    return device.hardware_status === 'live' ? 'var(--moss-600)' : 'var(--walnut)';
  }
  if (device.category === 'leak') {
    return device.state === 'wet' ? 'var(--destructive)' : 'var(--moss-600)';
  }
  if (device.category === 'climate') {
    if (device.state === 'heating') return 'var(--clay)';
    if (device.state === 'cooling') return 'var(--blue-dusk)';
    if (device.state === 'paused_window') return 'var(--chart-5)';
    return 'var(--muted-foreground)';
  }
  if (device.category === 'light' || device.category === 'plug') {
    return device.state === 'on' ? 'var(--chart-5)' : 'var(--muted-foreground)';
  }
  if (device.category === 'vacuum') {
    return device.state === 'cleaning' ? 'var(--moss-600)' : 'var(--muted-foreground)';
  }
  if (device.category === 'air_quality') {
    return device.state === 'alert' ? 'var(--destructive)' : 'var(--blue-dusk)';
  }
  if (device.category === 'window') {
    return device.state === 'open' ? 'var(--clay)' : 'var(--muted-foreground)';
  }
  if (device.category === 'presence') {
    return device.state === 'occupied' ? 'var(--moss-600)' : 'var(--muted-foreground)';
  }
  return 'var(--walnut)';
}

function roomThermalClass(roomStat, layer) {
  if (!roomStat) return '';
  if (roomStat.active_leaks > 0) return 'is-room-alert';
  if (layer !== 'climate' && layer !== 'all') return '';
  if (typeof roomStat.temp_f !== 'number') return '';
  if (roomStat.temp_f >= 72) return 'is-room-warm';
  if (roomStat.temp_f <= 63) return 'is-room-cool';
  return 'is-room-mild';
}

function DeviceVectorIcon({ category }) {
  // Crisp minimalist architectural icon strokes inside 2.2-unit pin badge (replaces raw letters)
  const common = {
    fill: 'none',
    stroke: 'var(--primary-foreground)',
    strokeWidth: 0.34,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  };
  switch (category) {
    case 'light':
      return (
        <g {...common}>
          <circle cx={0} cy={-0.35} r={0.72} />
          <path d="M -0.4 0.65 L 0.4 0.65 M -0.25 1.0 L 0.25 1.0" />
        </g>
      );
    case 'plug':
      return (
        <g {...common}>
          <path d="M -0.45 -0.95 L -0.45 -0.35 M 0.45 -0.95 L 0.45 -0.35" />
          <path d="M -0.75 -0.35 L 0.75 -0.35 L 0.55 0.45 Q 0 0.9 -0.55 0.45 Z" />
          <path d="M 0 0.7 L 0 1.1" />
        </g>
      );
    case 'climate':
      return (
        <g {...common}>
          <path d="M 0 -0.95 L 0 0.45" />
          <circle cx={0} cy={0.65} r={0.42} fill="var(--primary-foreground)" stroke="none" />
          <path d="M 0.45 -0.55 L 0.85 -0.55 M 0.45 -0.1 L 0.85 -0.1" />
        </g>
      );
    case 'leak':
      return (
        <path
          {...common}
          d="M 0 -1.0 C 0.55 -0.25 0.75 0.25 0.75 0.52 A 0.75 0.75 0 1 1 -0.75 0.52 C -0.75 0.25 -0.55 -0.25 0 -1.0 Z"
        />
      );
    case 'air_quality':
      return (
        <g {...common}>
          <path d="M -0.95 -0.4 L 0.45 -0.4 Q 0.9 -0.4 0.9 -0.8" />
          <path d="M -0.95 0.1 L 0.8 0.1" />
          <path d="M -0.95 0.6 L 0.35 0.6 Q 0.75 0.6 0.75 0.95" />
        </g>
      );
    case 'vacuum':
      return (
        <g {...common}>
          <circle cx={0} cy={0} r={0.95} />
          <circle cx={0} cy={-0.15} r={0.28} />
          <path d="M -0.45 0.55 L 0.45 0.55" />
        </g>
      );
    case 'window':
      return (
        <g {...common}>
          <rect x={-0.85} y={-0.85} width={1.7} height={1.7} rx={0.15} />
          <path d="M 0 -0.85 L 0 0.85 M -0.85 0 L 0.85 0" />
        </g>
      );
    case 'presence':
      return (
        <g {...common}>
          <circle cx={0} cy={0.3} r={0.26} fill="var(--primary-foreground)" stroke="none" />
          <path d="M -0.55 -0.1 A 0.72 0.72 0 0 1 0.55 -0.1" />
          <path d="M -0.9 -0.5 A 1.18 1.18 0 0 1 0.9 -0.5" />
        </g>
      );
    case 'media':
      return (
        <g {...common}>
          <rect x={-0.62} y={-0.95} width={1.24} height={1.9} rx={0.35} />
          <circle cx={0} cy={0.3} r={0.32} />
          <circle cx={0} cy={-0.45} r={0.12} fill="var(--primary-foreground)" stroke="none" />
        </g>
      );
    default:
      return <circle cx={0} cy={0} r={0.45} fill="var(--primary-foreground)" />;
  }
}

function RoomFurnitureSketch({ room, rx, ry, rw, rh }) {
  const id = String(room.id || '').toLowerCase();
  const stroke = 'var(--border)';
  if (id.includes('living')) {
    return (
      <g opacity={0.55} fill="none" stroke={stroke} strokeWidth={0.32} pointerEvents="none">
        {/* Desk */}
        <rect x={rx + 2.2} y={ry + rh * 0.28} width={4.2} height={9} rx={0.4} />
        {/* Sofa */}
        <rect x={rx + rw * 0.44} y={ry + rh * 0.32} width={rw * 0.34} height={5.2} rx={0.7} />
        {/* Coffee table */}
        <rect x={rx + rw * 0.49} y={ry + rh * 0.54} width={rw * 0.22} height={3.2} rx={0.4} />
        {/* Media console */}
        <rect x={rx + rw * 0.34} y={ry + rh - 4.2} width={rw * 0.36} height={2.2} rx={0.3} />
      </g>
    );
  }
  if (id.includes('bed')) {
    return (
      <g opacity={0.55} fill="none" stroke={stroke} strokeWidth={0.32} pointerEvents="none">
        {/* Bed */}
        <rect x={rx + rw - 14.5} y={ry + rh * 0.3} width={12.5} height={11.5} rx={0.6} />
        <line x1={rx + rw - 5.2} y1={ry + rh * 0.3} x2={rx + rw - 5.2} y2={ry + rh * 0.3 + 11.5} />
        {/* Dresser */}
        <rect x={rx + 1.8} y={ry + rh * 0.36} width={2.8} height={8.5} rx={0.3} />
      </g>
    );
  }
  if (id.includes('kitchen')) {
    return (
      <g opacity={0.55} fill="none" stroke={stroke} strokeWidth={0.32} pointerEvents="none">
        <path d={`M ${rx + 1.2} ${ry + 4.8} V ${ry + rh - 1.2} H ${rx + rw - 1.6}`} />
        <rect x={rx + 1.2} y={ry + 4.8} width={3.6} height={rh - 6} />
      </g>
    );
  }
  return null;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export default function FloorPlanOverlay({
  layout,
  devices,
  roomSummary,
  layer = 'all',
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

  const visibleDevices = devices.filter((d) => matchesLayer(d, layer));

  return (
    <div className="sh-plan-wrap">
      <svg
        ref={svgRef}
        className={`sh-plan-svg ${editing ? 'is-editing' : ''}`}
        viewBox={`0 0 ${VB_W} ${VB_H}`}
        role="img"
        aria-label="Apartment layout and devices"
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
      >
        <defs>
          <pattern id="sh-arch-grid" width="4" height="4" patternUnits="userSpaceOnUse">
            <path d="M 4 0 L 0 0 0 4" fill="none" stroke="var(--border)" strokeWidth="0.16" opacity={editing ? 0.75 : 0.3} />
          </pattern>
        </defs>
        <rect x="0" y="0" width={VB_W} height={VB_H} fill="url(#sh-arch-grid)" />

        <g className="sh-rooms">
          {rooms.map((room) => {
            const rx = (room.x / 100) * VB_W;
            const ry = (room.y / 100) * VB_H;
            const rw = (room.w / 100) * VB_W;
            const rh = (room.h / 100) * VB_H;
            const isSel = editing && room.id === selectedRoomId;
            const stat = roomSummary?.[room.id];
            const thermalClass = roomThermalClass(stat, layer);
            return (
              <g key={room.id}>
                <rect
                  x={rx}
                  y={ry}
                  width={rw}
                  height={rh}
                  rx={0.9}
                  className={`sh-room-rect ${thermalClass} ${isSel ? 'is-selected' : ''}`}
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
                <RoomFurnitureSketch room={room} rx={rx} ry={ry} rw={rw} rh={rh} />
                <text x={rx + 1.8} y={ry + 3.4} className="sh-room-label">
                  {room.name}
                </text>
                {typeof stat?.temp_f === 'number' && rw >= 16 && (
                  <text x={rx + rw - 1.8} y={ry + 3.4} textAnchor="end" className="sh-room-reading">
                    {stat.temp_f}°F
                  </text>
                )}
                {editing && (
                  <rect
                    x={rx + rw - 2.6}
                    y={ry + rh - 2.6}
                    width={2.6}
                    height={2.6}
                    rx={0.3}
                    className="sh-room-handle"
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

        <g className="sh-pins">
          {visibleDevices.map((dev) => {
            const cx = (dev.x_pct / 100) * VB_W;
            const cy = (dev.y_pct / 100) * VB_H;
            const fill = pinTone(dev, layer);
            const selected = dev.entity_id === selectedId;
            const isAlert = (dev.category === 'leak' && dev.state === 'wet') || dev.state === 'alert';
            const r = selected ? 2.55 : 2.15;
            return (
              <g
                key={dev.entity_id}
                transform={`translate(${cx} ${cy})`}
                className={`sh-pin ${selected ? 'is-selected' : ''} ${editing ? 'is-draggable' : ''}`}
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
                {selected && (
                  <circle
                    r={r + 0.95}
                    fill="none"
                    stroke="var(--ring)"
                    strokeWidth={0.55}
                  />
                )}
                {isAlert ? (
                  <rect
                    x={-r}
                    y={-r}
                    width={r * 2}
                    height={r * 2}
                    rx={0.55}
                    fill={fill}
                    stroke="var(--card)"
                    strokeWidth={0.4}
                  />
                ) : (
                  <circle
                    r={r}
                    fill={fill}
                    stroke={dev.hardware_status === 'live' ? 'var(--foreground)' : 'var(--card)'}
                    strokeWidth={selected ? 0.55 : 0.35}
                  />
                )}
                <DeviceVectorIcon category={dev.category} />
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
