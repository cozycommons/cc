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
    default: return 'I';
  }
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
        {editing && (
          <defs>
            <pattern id="sh-edit-grid" width="5" height="5" patternUnits="userSpaceOnUse">
              <path d="M 5 0 L 0 0 0 5" fill="none" stroke="var(--border)" strokeWidth="0.22" />
            </pattern>
          </defs>
        )}
        {editing && <rect x="0" y="0" width={VB_W} height={VB_H} fill="url(#sh-edit-grid)" />}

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
                  rx={0.75}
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
                <text x={rx + 1.6} y={ry + 3.4} className="sh-room-label">
                  {room.name}
                </text>
                {typeof stat?.temp_f === 'number' && rw >= 16 && (
                  <text x={rx + rw - 1.6} y={ry + 3.4} textAnchor="end" className="sh-room-reading">
                    {stat.temp_f}°F
                  </text>
                )}
                {editing && (
                  <rect
                    x={rx + rw - 2.6}
                    y={ry + rh - 2.6}
                    width={2.6}
                    height={2.6}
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
            const r = selected ? 2.35 : 2.0;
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
                    r={r + 0.9}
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
                    rx={0.4}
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
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={1.85}
                  fill="var(--primary-foreground)"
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
