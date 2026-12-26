import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ClipboardCopy,
  Download,
  ImagePlus,
  Plus,
  Redo2,
  RotateCw,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '../components/ui/button.jsx';
import { Input } from '../components/ui/input.jsx';
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control.jsx';
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from '../components/ui/slider.jsx';
import { Textarea } from '../components/ui/textarea.jsx';
import ApartmentView from './ApartmentView.jsx';
import {
  buildAgentImportPrompt,
  FURNITURE_CATALOG,
  furnitureDimensions,
  hydrateEditableLayout,
  normalizeLayoutInput,
  remapDevicesToLayout,
  roomAtPoint,
} from './layoutSchema.js';

const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const round1 = (value) => Math.round(value * 10) / 10;

function catalogLabel(type) {
  return FURNITURE_CATALOG.find((item) => item.type === type)?.label ?? type;
}

function deviceColor(device) {
  if (device.category === 'light' || device.category === 'plug') return '#e59c38';
  if (device.category === 'climate') return '#d46b42';
  if (device.category === 'leak') return 'var(--destructive)';
  return 'var(--primary)';
}

export default function LayoutEditor({
  initialLayout,
  initialPins,
  devices,
  saving,
  canSaveToAccount,
  onSave,
  onCancel,
}) {
  const [draft, setDraft] = useState(() => hydrateEditableLayout(initialLayout));
  const [pins, setPins] = useState(() => ({ ...(initialPins || {}) }));
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);

  const [layer, setLayer] = useState('rooms');
  const [selectedRoomId, setSelectedRoomId] = useState(() => draft.rooms[0]?.id ?? null);
  const [selectedFurnitureId, setSelectedFurnitureId] = useState(() => draft.furniture[0]?.id ?? null);
  const [selectedDeviceId, setSelectedDeviceId] = useState(() => devices[0]?.entity_id ?? null);

  const [traceUrl, setTraceUrl] = useState('');
  const [traceOpacity, setTraceOpacity] = useState(38);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const jsonInputRef = useRef(null);
  const imageInputRef = useRef(null);

  useEffect(() => () => {
    if (traceUrl) URL.revokeObjectURL(traceUrl);
  }, [traceUrl]);

  const mappedDevices = useMemo(
    () => remapDevicesToLayout(devices, draft, pins),
    [devices, draft, pins],
  );

  const previewRooms = useMemo(
    () => draft.rooms.map((room) => {
      const own = mappedDevices.filter((dev) => dev.room === room.id);
      const lit = own.some((dev) => (dev.category === 'light' || dev.category === 'plug') && dev.state === 'on');
      return { ...room, devices: own, lit, brightness: 0.8, kelvin: 3200, temperature: null };
    }),
    [draft.rooms, mappedDevices],
  );

  const selectedRoom = draft.rooms.find((room) => room.id === selectedRoomId) ?? null;
  const selectedFurniture = draft.furniture.find((item) => item.id === selectedFurnitureId) ?? null;
  const selectedDevice = mappedDevices.find((dev) => dev.entity_id === selectedDeviceId) ?? null;

  function pushUndo(nextDraft, nextPins) {
    setUndoStack((prev) => [...prev.slice(-29), { draft, pins }]);
    setRedoStack([]);
    if (nextDraft !== undefined) setDraft(nextDraft);
    if (nextPins !== undefined) setPins(nextPins);
  }

  function handleUndo() {
    if (!undoStack.length) return;
    const prev = undoStack[undoStack.length - 1];
    setRedoStack((stack) => [...stack, { draft, pins }]);
    setUndoStack((stack) => stack.slice(0, -1));
    setDraft(prev.draft);
    setPins(prev.pins);
  }

  function handleRedo() {
    if (!redoStack.length) return;
    const next = redoStack[redoStack.length - 1];
    setUndoStack((stack) => [...stack, { draft, pins }]);
    setRedoStack((stack) => stack.slice(0, -1));
    setDraft(next.draft);
    setPins(next.pins);
  }

  function svgPoint(event) {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - rect.left) / rect.width) * 100, 0, 100),
      y: clamp(((event.clientY - rect.top) / rect.height) * 100, 0, 100),
    };
  }

  function beginDrag(event, payload) {
    event.stopPropagation();
    const pt = svgPoint(event);
    setUndoStack((prev) => [...prev.slice(-29), { draft, pins }]);
    setRedoStack([]);
    dragRef.current = { ...payload, startX: pt.x, startY: pt.y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(event) {
    const drag = dragRef.current;
    if (!drag) return;
    const pt = svgPoint(event);
    const dx = pt.x - drag.startX;
    const dy = pt.y - drag.startY;

    if (drag.kind === 'room-move') {
      setDraft((prev) => ({
        ...prev,
        rooms: prev.rooms.map((room) => (
          room.id === drag.id
            ? {
              ...room,
              x: round1(clamp(drag.originX + dx, 0, 100 - room.w)),
              y: round1(clamp(drag.originY + dy, 0, 100 - room.h)),
            }
            : room
        )),
      }));
    } else if (drag.kind === 'room-resize') {
      setDraft((prev) => ({
        ...prev,
        rooms: prev.rooms.map((room) => (
          room.id === drag.id
            ? {
              ...room,
              w: round1(clamp(drag.originW + dx, 8, 100 - room.x)),
              h: round1(clamp(drag.originH + dy, 8, 100 - room.y)),
            }
            : room
        )),
      }));
    } else if (drag.kind === 'furn-move') {
      setDraft((prev) => ({
        ...prev,
        furniture: prev.furniture.map((piece) => {
          if (piece.id !== drag.id) return piece;
          const dims = furnitureDimensions(piece);
          const x = round1(clamp(drag.originX + dx, 0, 100 - dims.w));
          const y = round1(clamp(drag.originY + dy, 0, 100 - dims.h));
          return {
            ...piece,
            x,
            y,
            room: roomAtPoint(prev.rooms, x + dims.w / 2, y + dims.h / 2) ?? piece.room,
          };
        }),
      }));
    } else if (drag.kind === 'furn-resize') {
      setDraft((prev) => ({
        ...prev,
        furniture: prev.furniture.map((piece) => {
          if (piece.id !== drag.id) return piece;
          const rotated = piece.rotation === 90 || piece.rotation === 270;
          const nextVisW = clamp(drag.originW + dx, 3, 100 - piece.x);
          const nextVisH = clamp(drag.originH + dy, 3, 100 - piece.y);
          return {
            ...piece,
            w: round1(rotated ? nextVisH : nextVisW),
            h: round1(rotated ? nextVisW : nextVisH),
          };
        }),
      }));
    } else if (drag.kind === 'device-move') {
      setPins((prev) => ({
        ...prev,
        [drag.id]: {
          x_pct: round1(clamp(pt.x, 1, 99)),
          y_pct: round1(clamp(pt.y, 1, 99)),
        },
      }));
    }
  }

  function endDrag() {
    dragRef.current = null;
  }

  function applyImportedJson(rawText) {
    setError('');
    try {
      const parsed = normalizeLayoutInput(JSON.parse(rawText));
      const hydrated = hydrateEditableLayout(parsed.layout);
      pushUndo(hydrated, parsed.devicePins ? { ...pins, ...parsed.devicePins } : pins);
      setSelectedRoomId(hydrated.rooms[0]?.id ?? null);
      setSelectedFurnitureId(hydrated.furniture[0]?.id ?? null);
      setShowPaste(false);
      setPasteText('');
      setNotice(`Imported ${hydrated.rooms.length} rooms and ${hydrated.furniture.length} furniture items.`);
    } catch (reason) {
      setError(reason.message || 'Could not parse floor plan JSON.');
    }
  }

  function handleJsonFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => applyImportedJson(String(reader.result || '{}'));
    reader.readAsText(file);
  }

  function handleTraceFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (traceUrl) URL.revokeObjectURL(traceUrl);
    setTraceUrl(URL.createObjectURL(file));
    setNotice('Loaded local floor plan image for tracing.');
  }

  function handleExportJson() {
    const payload = {
      version: 2,
      rooms: draft.rooms,
      furniture: draft.furniture,
      ...(Object.keys(pins).length > 0 ? { device_pins: pins } : {}),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'apartment-layout.json';
    link.click();
    URL.revokeObjectURL(url);
    setNotice('Exported apartment-layout.json.');
  }

  async function handleCopyAgentPrompt() {
    try {
      await navigator.clipboard.writeText(buildAgentImportPrompt());
      setNotice('Copied agent floor-plan prompt to clipboard.');
    } catch {
      setShowPaste(true);
      setPasteText(buildAgentImportPrompt());
      setNotice('Prompt ready to copy from the box below.');
    }
  }

  function addRoom() {
    const id = `room_${Date.now().toString(36)}`;
    const next = {
      ...draft,
      rooms: [...draft.rooms, { id, name: 'New Room', x: 10, y: 10, w: 28, h: 28, windows: [] }],
    };
    pushUndo(next, undefined);
    setLayer('rooms');
    setSelectedRoomId(id);
  }

  function deleteSelectedRoom() {
    if (!selectedRoom || draft.rooms.length <= 1) return;
    const remaining = draft.rooms.filter((room) => room.id !== selectedRoom.id);
    pushUndo({ ...draft, rooms: remaining }, undefined);
    setSelectedRoomId(remaining[0]?.id ?? null);
  }

  function toggleWindowEdge(edge) {
    if (!selectedRoom) return;
    const existing = selectedRoom.windows ?? [];
    const nextEdges = existing.includes(edge)
      ? existing.filter((item) => item !== edge)
      : [...existing, edge];
    pushUndo({
      ...draft,
      rooms: draft.rooms.map((room) => (
        room.id === selectedRoom.id ? { ...room, windows: nextEdges } : room
      )),
    }, undefined);
  }

  function addFurniturePiece(spec) {
    const id = `${spec.type}_${Date.now().toString(36)}`;
    const anchor = selectedRoom ?? draft.rooms[0];
    const x = round1(clamp((anchor?.x ?? 20) + 4, 2, 98 - spec.w));
    const y = round1(clamp((anchor?.y ?? 20) + 4, 2, 98 - spec.h));
    const piece = {
      id,
      type: spec.type,
      room: anchor?.id ?? 'living_room',
      x,
      y,
      w: spec.w,
      h: spec.h,
      rotation: 0,
    };
    pushUndo({ ...draft, furniture: [...draft.furniture, piece] }, undefined);
    setLayer('furniture');
    setSelectedFurnitureId(id);
  }

  function rotateSelectedFurniture() {
    if (!selectedFurniture) return;
    const nextRot = ((selectedFurniture.rotation ?? 0) + 90) % 360;
    pushUndo({
      ...draft,
      furniture: draft.furniture.map((piece) => (
        piece.id === selectedFurniture.id ? { ...piece, rotation: nextRot } : piece
      )),
    }, undefined);
  }

  function deleteSelectedFurniture() {
    if (!selectedFurniture) return;
    const remaining = draft.furniture.filter((piece) => piece.id !== selectedFurniture.id);
    pushUndo({ ...draft, furniture: remaining }, undefined);
    setSelectedFurnitureId(remaining[0]?.id ?? null);
  }

  return (
    <section className="sh-editor" aria-label="Apartment layout editor">
      <div className="sh-editor-bar">
        <div className="sh-editor-bar-left">
          <h1>Edit apartment layout</h1>
          <SegmentedControl aria-label="Edit layer" value={layer} onValueChange={setLayer}>
            <SegmentedControlItem value="rooms">Rooms</SegmentedControlItem>
            <SegmentedControlItem value="furniture">Furniture</SegmentedControlItem>
            <SegmentedControlItem value="devices">Devices</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="sh-editor-actions">
          <Button type="button" variant="ghost" size="sm" onClick={handleUndo} disabled={!undoStack.length}>
            <Undo2 size={14} aria-hidden="true" />
            Undo
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={handleRedo} disabled={!redoStack.length}>
            <Redo2 size={14} aria-hidden="true" />
            Redo
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => jsonInputRef.current?.click()}>
            <Upload size={14} aria-hidden="true" />
            Import JSON
          </Button>
          <input
            ref={jsonInputRef}
            type="file"
            accept="application/json,.json"
            className="sr-only"
            aria-label="Import floor plan JSON file"
            onChange={handleJsonFile}
          />
          <Button type="button" variant="outline" size="sm" onClick={() => setShowPaste((value) => !value)}>
            Paste JSON
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleExportJson}>
            <Download size={14} aria-hidden="true" />
            Export JSON
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleCopyAgentPrompt}>
            <ClipboardCopy size={14} aria-hidden="true" />
            Copy agent prompt
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={saving}
            onClick={() => onSave(draft, pins)}
          >
            {saving ? 'Saving…' : (canSaveToAccount ? 'Save to account' : 'Save layout')}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
        </div>
      </div>

      {notice && <p className="sh-editor-notice" role="status">{notice}</p>}
      {error && <p className="sh-editor-error" role="alert">{error}</p>}

      {showPaste && (
        <div className="sh-paste-box">
          <label htmlFor="sh-paste-json">Floor plan JSON</label>
          <Textarea
            id="sh-paste-json"
            rows={6}
            value={pasteText}
            onChange={(event) => setPasteText(event.target.value)}
            placeholder='{"version":2,"rooms":[...],"furniture":[...]}'
          />
          <div className="sh-paste-actions">
            <Button type="button" size="sm" onClick={() => applyImportedJson(pasteText)}>
              Apply JSON
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowPaste(false)}>
              Close
            </Button>
          </div>
        </div>
      )}

      <div className="sh-editor-grid">
        <div className="sh-blueprint-card">
          <div className="sh-trace-bar">
            <Button type="button" variant="outline" size="sm" onClick={() => imageInputRef.current?.click()}>
              <ImagePlus size={14} aria-hidden="true" />
              {traceUrl ? 'Replace trace image' : 'Trace floor plan image'}
            </Button>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="sr-only"
              aria-label="Upload local floor plan image for tracing"
              onChange={handleTraceFile}
            />
            {traceUrl && (
              <>
                <div className="sh-trace-slider">
                  <span>Opacity</span>
                  <Slider
                    value={traceOpacity}
                    min={10}
                    max={85}
                    step={5}
                    onValueChange={setTraceOpacity}
                  >
                    <SliderControl>
                      <SliderTrack>
                        <SliderIndicator />
                        <SliderThumb aria-label="Trace image opacity" />
                      </SliderTrack>
                    </SliderControl>
                  </Slider>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    URL.revokeObjectURL(traceUrl);
                    setTraceUrl('');
                  }}
                >
                  <X size={14} aria-hidden="true" />
                  Clear
                </Button>
              </>
            )}
          </div>

          <svg
            ref={svgRef}
            className="sh-blueprint-svg"
            viewBox="0 0 100 100"
            role="application"
            aria-label="Interactive 2D floor plan canvas"
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <defs>
              <pattern id="sh-bp-grid" width="10" height="10" patternUnits="userSpaceOnUse">
                <path d="M 10 0 L 0 0 0 10" fill="none" stroke="var(--border)" strokeWidth="0.25" />
              </pattern>
            </defs>
            <rect width="100" height="100" fill="url(#sh-bp-grid)" />

            {traceUrl && (
              <image
                href={traceUrl}
                x="0"
                y="0"
                width="100"
                height="100"
                preserveAspectRatio="xMidYMid meet"
                opacity={traceOpacity / 100}
                pointerEvents="none"
              />
            )}

            {draft.rooms.map((room) => {
              const selected = layer === 'rooms' && room.id === selectedRoomId;
              const edges = room.windows ?? [];
              return (
                <g key={room.id} className={layer === 'rooms' ? 'is-layer-active' : 'is-layer-bg'}>
                  <rect
                    className={`sh-bp-room ${selected ? 'is-selected' : ''}`}
                    x={room.x}
                    y={room.y}
                    width={room.w}
                    height={room.h}
                    onPointerDown={(event) => {
                      setSelectedRoomId(room.id);
                      if (layer === 'rooms') {
                        beginDrag(event, { kind: 'room-move', id: room.id, originX: room.x, originY: room.y });
                      }
                    }}
                  />
                  {edges.includes('north') && (
                    <line className="sh-bp-window" x1={room.x + room.w * 0.22} y1={room.y} x2={room.x + room.w * 0.78} y2={room.y} />
                  )}
                  {edges.includes('west') && (
                    <line className="sh-bp-window" x1={room.x} y1={room.y + room.h * 0.22} x2={room.x} y2={room.y + room.h * 0.78} />
                  )}
                  {edges.includes('east') && (
                    <line className="sh-bp-window" x1={room.x + room.w} y1={room.y + room.h * 0.22} x2={room.x + room.w} y2={room.y + room.h * 0.78} />
                  )}
                  {edges.includes('south') && (
                    <line className="sh-bp-window" x1={room.x + room.w * 0.22} y1={room.y + room.h} x2={room.x + room.w * 0.78} y2={room.y + room.h} />
                  )}
                  <text className="sh-bp-room-label" x={room.x + 2} y={room.y + 4.5}>
                    {room.name}
                  </text>
                  {selected && (
                    <rect
                      className="sh-bp-handle"
                      x={room.x + room.w - 2.6}
                      y={room.y + room.h - 2.6}
                      width="3.2"
                      height="3.2"
                      rx="0.6"
                      onPointerDown={(event) => beginDrag(event, {
                        kind: 'room-resize',
                        id: room.id,
                        originW: room.w,
                        originH: room.h,
                      })}
                    />
                  )}
                </g>
              );
            })}

            {draft.furniture.map((piece) => {
              const dims = furnitureDimensions(piece);
              const selected = layer === 'furniture' && piece.id === selectedFurnitureId;
              const isRug = piece.type === 'rug';
              return (
                <g key={piece.id} className={layer === 'furniture' ? 'is-layer-active' : 'is-layer-muted'}>
                  <rect
                    className={`sh-bp-furn ${isRug ? 'is-rug' : ''} ${selected ? 'is-selected' : ''}`}
                    x={piece.x}
                    y={piece.y}
                    width={dims.w}
                    height={dims.h}
                    rx="0.9"
                    onPointerDown={(event) => {
                      setLayer('furniture');
                      setSelectedFurnitureId(piece.id);
                      beginDrag(event, { kind: 'furn-move', id: piece.id, originX: piece.x, originY: piece.y });
                    }}
                  />
                  {dims.w >= 9 && dims.h >= 6 && (
                    <text
                      className="sh-bp-furn-label"
                      x={piece.x + dims.w / 2}
                      y={piece.y + dims.h / 2}
                      textAnchor="middle"
                      dominantBaseline="central"
                    >
                      {piece.label || catalogLabel(piece.type)}
                    </text>
                  )}
                  {selected && (
                    <rect
                      className="sh-bp-handle"
                      x={piece.x + dims.w - 2.2}
                      y={piece.y + dims.h - 2.2}
                      width="2.8"
                      height="2.8"
                      rx="0.6"
                      onPointerDown={(event) => beginDrag(event, {
                        kind: 'furn-resize',
                        id: piece.id,
                        originW: dims.w,
                        originH: dims.h,
                      })}
                    />
                  )}
                </g>
              );
            })}

            {mappedDevices.map((device) => {
              const selected = layer === 'devices' && device.entity_id === selectedDeviceId;
              const interactive = layer === 'devices';
              return (
                <g
                  key={device.entity_id}
                  className={`sh-bp-device ${selected ? 'is-selected' : ''}`}
                  opacity={interactive ? 1 : 0.32}
                  pointerEvents={interactive ? 'auto' : 'none'}
                  onPointerDown={interactive ? (event) => {
                    setSelectedDeviceId(device.entity_id);
                    beginDrag(event, { kind: 'device-move', id: device.entity_id });
                  } : undefined}
                >
                  <title>{device.name}</title>
                  <circle
                    cx={device.x_pct}
                    cy={device.y_pct}
                    r={selected ? 2.6 : (interactive ? 1.9 : 1.25)}
                    fill={deviceColor(device)}
                    stroke="var(--card)"
                    strokeWidth={interactive ? '0.6' : '0.35'}
                  />
                </g>
              );
            })}
          </svg>
        </div>

        <div className="sh-editor-side">
          <div className="sh-editor-preview">
            <ApartmentView
              rooms={previewRooms}
              furniture={draft.furniture}
              selectedId={selectedRoomId}
              onSelect={(id) => {
                setLayer('rooms');
                setSelectedRoomId(id);
              }}
            />
          </div>

          <div className="sh-inspector-card">
            {layer === 'rooms' && (
              <div className="sh-inspector-body">
                <div className="sh-inspector-head">
                  <h2>Room</h2>
                  <Button type="button" variant="outline" size="sm" onClick={addRoom}>
                    <Plus size={14} aria-hidden="true" />
                    Add room
                  </Button>
                </div>
                {selectedRoom ? (
                  <>
                    <div className="sh-field-row">
                      <label htmlFor="sh-ed-room-name">Room name</label>
                      <Input
                        id="sh-ed-room-name"
                        value={selectedRoom.name}
                        onChange={(event) => {
                          const nextName = event.target.value;
                          setDraft((prev) => ({
                            ...prev,
                            rooms: prev.rooms.map((room) => (
                              room.id === selectedRoom.id ? { ...room, name: nextName } : room
                            )),
                          }));
                        }}
                      />
                    </div>
                    <div className="sh-window-toggles">
                      <span>Exterior windows</span>
                      <div className="sh-pill-wrap">
                        {['north', 'west'].map((edge) => {
                          const active = (selectedRoom.windows ?? []).includes(edge);
                          return (
                            <button
                              key={edge}
                              type="button"
                              className={`sh-scene-pill ${active ? 'is-active' : ''}`}
                              aria-pressed={active}
                              onClick={() => toggleWindowEdge(edge)}
                            >
                              {edge === 'north' ? 'Top wall' : 'Left wall'}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    {draft.rooms.length > 1 && (
                      <Button type="button" variant="ghost" size="sm" onClick={deleteSelectedRoom}>
                        <Trash2 size={14} aria-hidden="true" />
                        Remove room
                      </Button>
                    )}
                  </>
                ) : (
                  <p className="sh-panel-empty">Select a room on the blueprint to resize or rename it.</p>
                )}
              </div>
            )}

            {layer === 'furniture' && (
              <div className="sh-inspector-body">
                <div className="sh-inspector-head">
                  <h2>{selectedFurniture ? (selectedFurniture.label || catalogLabel(selectedFurniture.type)) : 'Furniture'}</h2>
                  {selectedFurniture && (
                    <div className="sh-inspector-btns">
                      <Button type="button" variant="outline" size="sm" onClick={rotateSelectedFurniture}>
                        <RotateCw size={14} aria-hidden="true" />
                        Rotate 90°
                      </Button>
                      <Button type="button" variant="ghost" size="sm" onClick={deleteSelectedFurniture}>
                        <Trash2 size={14} aria-hidden="true" />
                        Remove
                      </Button>
                    </div>
                  )}
                </div>
                <div className="sh-palette-section">
                  <span>Add furniture</span>
                  <div className="sh-pill-wrap">
                    {FURNITURE_CATALOG.map((spec) => (
                      <button
                        key={spec.type}
                        type="button"
                        className="sh-palette-pill"
                        onClick={() => addFurniturePiece(spec)}
                      >
                        <Plus size={12} aria-hidden="true" />
                        {spec.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {layer === 'devices' && (
              <div className="sh-inspector-body">
                <div className="sh-inspector-head">
                  <h2>{selectedDevice ? selectedDevice.name : 'Smart devices'}</h2>
                  {selectedDevice && (
                    <span className="sh-meta-chip commons-tabular">
                      {`${Math.round(selectedDevice.x_pct)}, ${Math.round(selectedDevice.y_pct)}`}
                    </span>
                  )}
                </div>
                <div className="sh-device-pick-list">
                  {mappedDevices.map((device) => (
                    <button
                      key={device.entity_id}
                      type="button"
                      className={`sh-device-pick ${device.entity_id === selectedDeviceId ? 'is-selected' : ''}`}
                      onClick={() => setSelectedDeviceId(device.entity_id)}
                    >
                      <span className="sh-pick-dot" style={{ background: deviceColor(device) }} aria-hidden="true" />
                      <span>{device.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
