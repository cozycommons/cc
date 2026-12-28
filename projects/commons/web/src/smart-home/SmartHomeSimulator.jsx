import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Activity,
  Box,
  Clock,
  Droplets,
  Film,
  Flame,
  Home,
  Lamp,
  Laptop,
  Layers,
  Lightbulb,
  LogOut,
  Mic,
  Minus,
  Moon,
  Play,
  Plug,
  Plus,
  Radar,
  RotateCcw,
  ShieldCheck,
  Speaker,
  Thermometer,
  Wind,
  Zap,
} from 'lucide-react';
import { useAccountKey } from '../auth/sessionSync.js';
import { useCozyAuth } from '../auth/useCozyAuth';
import SiteHeader from '../components/SiteHeader.jsx';
import { SmartHomeIcon } from '../projects/ProjectIcons.jsx';
import { Button } from '../components/ui/button.jsx';
import { Input } from '../components/ui/input.jsx';
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import {
  fetchHomeState,
  resetHomeApiCache,
  revokeHomeToken,
  rotateHomeToken,
  updateHomeProfile,
} from './smartHomeApi';
import {
  applySandboxAction,
  buildRoomSummary,
  createSandboxSim,
  runSandboxVoice,
  sandboxToApiState,
  stepSandboxPtac,
  toggleSandboxDevice,
} from './sandboxEngine';
import Apartment3DView from './Apartment3DView';
import FloorPlanOverlay from './FloorPlanOverlay';
import TelemetryCharts from './TelemetryCharts';
import '../design/commons-theme.css';
import './simulator.css';

const VALID_LAYERS = new Set(['all', 'climate', 'lighting', 'air', 'cutover']);
const VALID_FILTERS = new Set(['all', 'live', 'simulated']);
const MAX_DEFAULT_EVENTS = 6;
const MAX_DEFAULT_DEVICES = 10;

const SCENE_BUTTONS = [
  { id: 'arrive', modeMatch: 'Home', label: 'Home', Icon: Home },
  { id: 'work', modeMatch: 'Work', label: 'Work', Icon: Laptop },
  { id: 'movie', modeMatch: 'Movie', label: 'Movie', Icon: Film },
  { id: 'cook', modeMatch: null, label: 'Cook', Icon: Flame },
  { id: 'goodnight', modeMatch: 'Sleep', label: 'Sleep', Icon: Moon },
  { id: 'leave', modeMatch: 'Away', label: 'Away', Icon: LogOut },
];

const QUICK_VOICE_PROMPTS = [
  'Set bedroom to 65',
  'Start vacuum',
  'Goodnight',
  'Is there a leak?',
];

function CategoryIcon({ category, size = 16 }) {
  switch (category) {
    case 'light': return <Lightbulb size={size} aria-hidden="true" />;
    case 'plug': return <Plug size={size} aria-hidden="true" />;
    case 'climate': return <Thermometer size={size} aria-hidden="true" />;
    case 'leak': return <Droplets size={size} aria-hidden="true" />;
    case 'air_quality': return <Wind size={size} aria-hidden="true" />;
    case 'vacuum': return <Activity size={size} aria-hidden="true" />;
    case 'window': return <Layers size={size} aria-hidden="true" />;
    case 'presence': return <Radar size={size} aria-hidden="true" />;
    case 'media': return <Speaker size={size} aria-hidden="true" />;
    default: return <Lamp size={size} aria-hidden="true" />;
  }
}

function formatTimestamp(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function normalizeLayoutImport(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rooms) || raw.rooms.length === 0) {
    throw new Error('Layout JSON must contain a non-empty rooms array.');
  }
  const rooms = raw.rooms.slice(0, 20).map((r, idx) => ({
    id: String(r.id || `room_${idx + 1}`).slice(0, 40),
    name: String(r.name || `Room ${idx + 1}`).slice(0, 40),
    x: Math.max(0, Math.min(92, Math.round(Number(r.x) || 0))),
    y: Math.max(0, Math.min(90, Math.round(Number(r.y) || 0))),
    w: Math.max(8, Math.min(100, Math.round(Number(r.w) || 20))),
    h: Math.max(10, Math.min(100, Math.round(Number(r.h) || 24))),
  }));
  return { rooms };
}

export default function SmartHomeSimulator() {
  const auth = useCozyAuth();
  return <Simulator key={useAccountKey(auth.user?.id)} auth={auth} />;
}

function Simulator({ auth: { loading: authLoading, user, supabase, signIn, refreshIdentity } }) {
  const [searchParams, setSearchParams] = useSearchParams();

  const rawMode = searchParams.get('mode');
  const mode = rawMode === 'live' ? 'live' : 'sandbox';
  const rawView = searchParams.get('view');
  const viewMode = rawView === '2d' ? '2d' : '3d';
  const rawLayer = searchParams.get('layer');
  const layer = VALID_LAYERS.has(rawLayer) ? rawLayer : 'all';
  const rawFilter = searchParams.get('filter');
  const filterStatus = VALID_FILTERS.has(rawFilter) ? rawFilter : 'all';

  const [liveData, setLiveData] = useState(null);
  const [sandboxSim, setSandboxSim] = useState(() => createSandboxSim());
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const [selectedId, setSelectedId] = useState('switch.office_light');
  const [selectedRoomId, setSelectedRoomId] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draftLayout, setDraftLayout] = useState(null);
  const [draftPins, setDraftPins] = useState({});
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);

  const [mintedToken, setMintedToken] = useState(null);
  const [confirming, setConfirming] = useState(null); // 'rotate' or 'revoke'
  const [voiceInput, setVoiceInput] = useState('');
  const [voiceLog, setVoiceLog] = useState(null);
  const [scrubIndex, setScrubIndex] = useState(null);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [showAllDevices, setShowAllDevices] = useState(false);

  const stage3DRef = useRef(null);
  const importInputRef = useRef(null);
  // Raised when the account is refused, so answers to earlier requests cannot bring its home or key back.
  const refusals = useRef(0);

  useEffect(() => registerPageAgent(), []);

  const setParam = useCallback((key, value, defaultValue) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === defaultValue) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const cancelEditing = useCallback(() => {
    setEditing(false);
    setDraftLayout(null);
    setDraftPins({});
    setUndoStack([]);
    setRedoStack([]);
    setSelectedRoomId(null);
  }, []);

  const showFailure = useCallback((err) => {
    setError(err.message || 'Could not load home state.');
    if (!err.accountChanged) return;
    refusals.current += 1;
    setLiveData(null);
    setMintedToken(null);
    setConfirming(null);
    setScrubIndex(null);
    setStatusMessage('');
    cancelEditing();
    // The standalone app has to ask who is signed in. On Commons the Supabase client reports it.
    void refreshIdentity?.();
  }, [cancelEditing, refreshIdentity]);

  /** Runs a request for the live home. Its result is dropped if the account was refused in the meantime. */
  const live = useCallback(async (request, onResult) => {
    const started = refusals.current;
    try {
      const result = await request();
      if (started === refusals.current) await onResult(result);
    } catch (err) {
      if (started === refusals.current) showFailure(err);
    }
  }, [showFailure]);

  const loadLive = useCallback(async () => {
    if (!user) return;
    setError('');
    await live(() => fetchHomeState(supabase), setLiveData);
  }, [live, supabase, user]);

  useEffect(() => {
    if (!user || mode !== 'live') return undefined;
    loadLive();
    const timer = window.setInterval(loadLive, 15000);
    return () => window.clearInterval(timer);
  }, [loadLive, user, mode]);

  useEffect(() => {
    if (!user) resetHomeApiCache();
  }, [user]);

  const data = useMemo(
    () => (mode === 'sandbox' ? sandboxToApiState(sandboxSim) : liveData),
    [mode, sandboxSim, liveData],
  );

  const activeLayout = editing && draftLayout ? draftLayout : data?.profile?.layout;

  const devices = useMemo(() => {
    const raw = data?.snapshot?.devices ?? [];
    if (!editing) return raw;
    return raw.map((d) => (draftPins[d.entity_id] ? { ...d, ...draftPins[d.entity_id] } : d));
  }, [data, editing, draftPins]);

  const filteredDevices = useMemo(() => {
    if (filterStatus === 'all') return devices;
    return devices.filter((d) => d.hardware_status === filterStatus);
  }, [devices, filterStatus]);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.entity_id === selectedId) ?? devices[0] ?? null,
    [devices, selectedId],
  );

  const selectedRoom = useMemo(
    () => (activeLayout?.rooms ?? []).find((r) => r.id === selectedRoomId) ?? null,
    [activeLayout, selectedRoomId],
  );

  const history = useMemo(() => data?.snapshot?.history ?? [], [data]);
  const activeCursor = history.length > 0
    ? (scrubIndex == null ? history.length - 1 : Math.max(0, Math.min(history.length - 1, scrubIndex)))
    : 0;
  const scrubbedPoint = history.length > 0 ? history[activeCursor] : null;
  const isScrubbingHistory = history.length > 1 && scrubIndex != null && scrubIndex < history.length - 1;

  const summary = data?.snapshot?.summary ?? null;
  const roomSummary = useMemo(
    () => data?.room_summary ?? data?.snapshot?.room_summary ?? buildRoomSummary(devices, summary),
    [data, devices, summary],
  );
  const energy = summary?.energy ?? null;

  function commitEditSnapshot(nextLayout, nextPins) {
    setUndoStack((prev) => [...prev.slice(-24), { layout: draftLayout, pins: draftPins }]);
    setRedoStack([]);
    if (nextLayout !== undefined) setDraftLayout(nextLayout);
    if (nextPins !== undefined) setDraftPins(nextPins);
  }

  function startEditing() {
    setDraftLayout(structuredClone(data?.profile?.layout ?? { rooms: [] }));
    setDraftPins({ ...data?.profile?.device_pins });
    setUndoStack([]);
    setRedoStack([]);
    setEditing(true);
    setStatusMessage('Editing apartment layout.');
  }

  function handleUndo() {
    if (!undoStack.length) return;
    const prev = undoStack[undoStack.length - 1];
    setRedoStack((r) => [...r, { layout: draftLayout, pins: draftPins }]);
    setUndoStack((u) => u.slice(0, -1));
    setDraftLayout(prev.layout);
    setDraftPins(prev.pins);
  }

  function handleRedo() {
    if (!redoStack.length) return;
    const next = redoStack[redoStack.length - 1];
    setUndoStack((u) => [...u, { layout: draftLayout, pins: draftPins }]);
    setRedoStack((r) => r.slice(0, -1));
    setDraftLayout(next.layout);
    setDraftPins(next.pins);
  }

  async function saveLayoutAndPins() {
    setError('');
    if (mode === 'sandbox') {
      setSandboxSim((prev) => ({ ...prev, layout: structuredClone(draftLayout), pins: { ...draftPins } }));
      setStatusMessage('Saved layout to sandbox.');
      cancelEditing();
      return;
    }
    setBusy(true);
    await live(() => updateHomeProfile(supabase, { layout: draftLayout, device_pins: draftPins }), (next) => {
      setLiveData(next);
      setStatusMessage('Saved apartment layout.');
      cancelEditing();
    });
    setBusy(false);
  }

  function handleExportLayout() {
    const payload = JSON.stringify(activeLayout ?? { rooms: [] }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'apartment-layout.json';
    a.click();
    URL.revokeObjectURL(url);
    setStatusMessage('Exported apartment-layout.json.');
  }

  function handleImportLayoutFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = normalizeLayoutImport(JSON.parse(String(reader.result || '{}')));
        commitEditSnapshot(parsed, undefined);
        setSelectedRoomId(parsed.rooms[0]?.id ?? null);
        setError('');
        setStatusMessage(`Imported ${parsed.rooms.length} rooms.`);
      } catch (err) {
        setError(err.message || 'Invalid layout JSON file.');
      }
    };
    reader.readAsText(file);
  }

  function handleMovePin(entityId, xPct, yPct) {
    setDraftPins((prev) => ({ ...prev, [entityId]: { x_pct: xPct, y_pct: yPct } }));
  }

  function handleMoveRoom(roomId, x, y) {
    setDraftLayout((prev) => ({
      ...prev,
      rooms: (prev?.rooms ?? []).map((r) => (r.id === roomId ? { ...r, x, y } : r)),
    }));
  }

  function handleResizeRoom(roomId, w, h) {
    setDraftLayout((prev) => ({
      ...prev,
      rooms: (prev?.rooms ?? []).map((r) => (r.id === roomId ? { ...r, w, h } : r)),
    }));
  }

  function handleRenameRoom(roomId, name) {
    commitEditSnapshot(
      {
        ...draftLayout,
        rooms: (draftLayout?.rooms ?? []).map((r) => (r.id === roomId ? { ...r, name } : r)),
      },
      undefined,
    );
  }

  function handleAddRoom() {
    const id = `room_${Date.now().toString(36)}`;
    commitEditSnapshot(
      {
        ...draftLayout,
        rooms: [...(draftLayout?.rooms ?? []), { id, name: 'New Room', x: 10, y: 10, w: 22, h: 28 }],
      },
      undefined,
    );
    setSelectedRoomId(id);
  }

  function handleDeleteRoom(roomId) {
    const remaining = (draftLayout?.rooms ?? []).filter((r) => r.id !== roomId);
    if (!remaining.length) return;
    commitEditSnapshot({ ...draftLayout, rooms: remaining }, undefined);
    setSelectedRoomId(null);
  }

  function handleSandboxAction(actionId) {
    setSandboxSim((prev) => applySandboxAction(prev, actionId));
    setScrubIndex(null);
    setStatusMessage(`Ran sandbox scenario: ${actionId.replace('_', ' ')}.`);
  }

  function handleSandboxDeviceToggle(entityId) {
    if (mode !== 'sandbox') return;
    setSandboxSim((prev) => toggleSandboxDevice(prev, entityId));
    setSelectedId(entityId);
    setScrubIndex(null);
  }

  function handleSandboxPtacStep(entityId, deltaF) {
    if (mode !== 'sandbox') return;
    setSandboxSim((prev) => stepSandboxPtac(prev, entityId, deltaF));
    setScrubIndex(null);
  }

  function runVoicePrompt(promptText) {
    const res = runSandboxVoice(sandboxSim, promptText);
    setSandboxSim(res.nextSim);
    setVoiceLog({ prompt: promptText.trim(), reply: res.reply, sttMs: res.sttMs, totalMs: res.totalMs });
    setScrubIndex(null);
    setVoiceInput('');
  }

  function handleVoiceSubmit(event) {
    event.preventDefault();
    runVoicePrompt(voiceInput);
  }

  function handleSelectDevice(entityId, focusCamera = false) {
    setSelectedId(entityId);
    if (focusCamera && viewMode === '3d' && !editing) {
      stage3DRef.current?.focusDevice(entityId);
    }
  }

  async function handleRotateToken() {
    setBusy(true);
    setError('');
    await live(() => rotateHomeToken(supabase), async (res) => {
      setMintedToken(res.token);
      setConfirming(null);
      setStatusMessage('Generated new ingest token.');
      await loadLive();
    });
    setBusy(false);
  }

  async function handleRevokeToken() {
    setBusy(true);
    setError('');
    await live(() => revokeHomeToken(supabase), async () => {
      setMintedToken(null);
      setConfirming(null);
      setStatusMessage('Revoked ingest token.');
      await loadLive();
    });
    setBusy(false);
  }

  const header = (
    <div className="sh-header-wrap">
      <SiteHeader product="Smart Home" to="/smart-home" icon={<SmartHomeIcon />} />
    </div>
  );

  if (authLoading && mode === 'live') {
    return (
      <div className="commons-theme sh-page">
        {header}
        <main className="sh-shell">
          <div className="sh-skeleton-stack" role="status" aria-label="Loading Smart Home">
            <div className="sh-skeleton-bar" />
            <div className="sh-skeleton-grid">
              <div className="sh-skeleton-card" />
              <div className="sh-skeleton-card" />
            </div>
          </div>
        </main>
      </div>
    );
  }

  if (!user && mode === 'live') {
    return (
      <div className="commons-theme sh-page">
        {header}
        <main className="sh-shell sh-signin">
          <section className="sh-card sh-signin-card">
            <h1>Smart Home</h1>
            <p className="sh-muted">
              Sign in with your Google account to view your apartment telemetry, or explore the interactive 3D 1-bedroom sandbox locally.
            </p>
            <div className="sh-signin-actions">
              <Button type="button" variant="default" onClick={signIn}>
                Sign in with Google
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => setParam('mode', 'sandbox', 'sandbox')}
              >
                Open 3D sandbox
              </Button>
            </div>
          </section>
        </main>
      </div>
    );
  }

  const sourceMode = data?.snapshot?.source_mode ?? 'offline';
  const liveCount = summary?.hardware_live ?? devices.filter((d) => d.hardware_status === 'live').length;
  const totalCount = summary?.hardware_total ?? devices.length;
  const allEvents = [...(data?.snapshot?.events ?? [])].reverse();
  const shownEvents = showAllEvents ? allEvents : allEvents.slice(0, MAX_DEFAULT_EVENTS);
  const shownDevices = showAllDevices ? filteredDevices : filteredDevices.slice(0, MAX_DEFAULT_DEVICES);

  const activeLivingF = scrubbedPoint?.living_room_temp_f ?? summary?.living_room_temp_f;
  const activeBedF = scrubbedPoint?.bedroom_temp_f ?? summary?.bedroom_temp_f;
  const activeOutF = scrubbedPoint?.outdoor_temp_f ?? summary?.outdoor_temp_f;
  const activeCo2 = scrubbedPoint?.co2_ppm ?? summary?.co2_ppm;
  const activeRh = scrubbedPoint?.humidity_pct ?? summary?.humidity_pct;
  const activePm25 = scrubbedPoint?.pm25_ugm3 ?? summary?.pm25_ugm3;
  const hasAirException = (activeCo2 ?? 0) >= 1200 || (activePm25 ?? 0) >= 35;

  const quickTileIds = [
    'switch.office_light',
    'switch.living_room_corner_lamp',
    'vacuum.apartment_bot',
    'media_player.living_room',
    'binary_sensor.living_window',
    'binary_sensor.kitchen_sink_leak',
  ];
  const quickTileDevices = quickTileIds
    .map((id) => devices.find((d) => d.entity_id === id))
    .filter(Boolean);

  return (
    <div className="commons-theme sh-page">
      {header}
      <main className="sh-shell">
        <div className="sh-toolbar">
          <div className="sh-title-group">
            <h1>{data?.profile?.name ?? 'Smart Home'}</h1>
            {sourceMode === 'offline' && <span className="sh-badge sh-badge-alert">Offline</span>}
            {mode === 'sandbox' && <span className="sh-badge sh-badge-warn">Sandbox</span>}
            <span className="sh-muted commons-tabular">
              {data?.snapshot?.received_at
                ? `Updated ${formatTimestamp(data.snapshot.received_at)}`
                : 'Awaiting outbound push'}
            </span>
          </div>

          <div className="sh-controls">
            <SegmentedControl
              aria-label="Data source"
              value={mode}
              onValueChange={(next) => {
                cancelEditing();
                setScrubIndex(null);
                setParam('mode', next, 'sandbox');
              }}
            >
              <SegmentedControlItem value="live">Live</SegmentedControlItem>
              <SegmentedControlItem value="sandbox">Sandbox</SegmentedControlItem>
            </SegmentedControl>

            {!editing && (
              <SegmentedControl
                aria-label="View mode"
                value={viewMode}
                onValueChange={(next) => setParam('view', next, '3d')}
              >
                <SegmentedControlItem value="3d">
                  <Box size={14} aria-hidden="true" />
                  3D
                </SegmentedControlItem>
                <SegmentedControlItem value="2d">
                  <Layers size={14} aria-hidden="true" />
                  2D Plan
                </SegmentedControlItem>
              </SegmentedControl>
            )}

            {!editing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={startEditing}
                disabled={busy || !data}
              >
                Edit layout
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" size="sm" onClick={handleAddRoom} disabled={busy}>
                  Add room
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={handleUndo} disabled={!undoStack.length}>
                  Undo
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={handleRedo} disabled={!redoStack.length}>
                  Redo
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={handleExportLayout}>
                  Export JSON
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => importInputRef.current?.click()}
                >
                  Import JSON
                </Button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="sr-only"
                  aria-label="Import layout JSON"
                  onChange={handleImportLayoutFile}
                />
                <Button type="button" variant="default" size="sm" onClick={saveLayoutAndPins} disabled={busy}>
                  Save layout
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={cancelEditing} disabled={busy}>
                  Cancel
                </Button>
              </>
            )}

            {mode === 'live' && (
              <Button type="button" variant="outline" size="sm" onClick={loadLive} disabled={busy}>
                Refresh
              </Button>
            )}
          </div>
        </div>

        <p className="sr-only" role="status" aria-live="polite">{statusMessage}</p>
        {error && <p role="alert" className="sh-error">{error}</p>}

        <section className="sh-hero-grid">
          <div className="sh-stage-card">
            <div className="sh-stage-topbar">
              {mode === 'sandbox' ? (
                <div className="sh-scene-dock" role="group" aria-label="Apartment scenes">
                  {SCENE_BUTTONS.map(({ id, modeMatch, label, Icon }) => {
                    const isActive = modeMatch && summary?.home_mode === modeMatch;
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`sh-scene-btn ${isActive ? 'is-active' : ''}`}
                        onClick={() => handleSandboxAction(id)}
                      >
                        <Icon size={15} aria-hidden="true" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="sh-stage-title">
                  <strong>{editing ? 'Edit apartment layout' : 'Live 3D apartment'}</strong>
                </div>
              )}

              <div className="sh-stage-filters">
                <SegmentedControl
                  aria-label="Map layer"
                  value={layer}
                  onValueChange={(next) => setParam('layer', next, 'all')}
                >
                  <SegmentedControlItem value="all">All</SegmentedControlItem>
                  <SegmentedControlItem value="climate">Climate</SegmentedControlItem>
                  <SegmentedControlItem value="lighting">Lights</SegmentedControlItem>
                  <SegmentedControlItem value="air">Air</SegmentedControlItem>
                  <SegmentedControlItem value="cutover">Cutover</SegmentedControlItem>
                </SegmentedControl>
              </div>
            </div>

            <div className="sh-viewport-shell">
              {viewMode === '3d' && !editing ? (
                <Apartment3DView
                  ref={stage3DRef}
                  cooking={devices.find((device) => device.entity_id === 'switch.kitchen_cooking')}
                  onBack={() => setParam('view', '2d', '3d')}
                  layout={activeLayout}
                  devices={filteredDevices}
                  roomSummary={roomSummary}
                  summary={summary}
                  layer={layer}
                  selectedId={selectedDevice?.entity_id ?? null}
                  canToggle={mode === 'sandbox'}
                  onSelect={(id) => handleSelectDevice(id, false)}
                  onToggle={handleSandboxDeviceToggle}
                />
              ) : (
                <FloorPlanOverlay
                  layout={activeLayout}
                  devices={filteredDevices}
                  roomSummary={roomSummary}
                  layer={layer}
                  selectedId={selectedDevice?.entity_id ?? null}
                  onSelect={(id) => handleSelectDevice(id, false)}
                  editing={editing}
                  onMovePin={handleMovePin}
                  onMoveRoom={handleMoveRoom}
                  onResizeRoom={handleResizeRoom}
                  selectedRoomId={selectedRoomId}
                  onSelectRoom={setSelectedRoomId}
                />
              )}

              <div className="sh-hud-strip commons-tabular" aria-label="Apartment status">
                <div className="sh-hud-chip">
                  <Thermometer size={14} aria-hidden="true" />
                  <span>Living / Bed</span>
                  <strong>{activeLivingF != null ? `${activeLivingF}° / ${activeBedF}°F` : '—'}</strong>
                  <span className="sh-hud-sub">{activeOutF != null ? `Out ${activeOutF}°F` : ''}</span>
                </div>
                <div className={`sh-hud-chip ${hasAirException ? 'is-alert' : ''}`}>
                  <Wind size={14} aria-hidden="true" />
                  <span>Air</span>
                  <strong>{activeCo2 != null ? `${Math.round(activeCo2)} ppm` : '—'}</strong>
                  <span className="sh-hud-sub">{activeRh != null ? `RH ${activeRh}% PM ${activePm25}` : ''}</span>
                </div>
                <div className="sh-hud-chip">
                  <Zap size={14} aria-hidden="true" />
                  <span>PTAC saved</span>
                  <strong>{energy ? `${energy.savings_pct}%` : '—'}</strong>
                  <span className="sh-hud-sub">{energy ? `$${Number(energy.saved_usd).toFixed(2)}` : ''}</span>
                </div>
                <div className={`sh-hud-chip ${summary?.active_leaks ? 'is-alert' : ''}`}>
                  <Droplets size={14} aria-hidden="true" />
                  <span>Leaks</span>
                  <strong>{summary ? (summary.active_leaks ? `${summary.active_leaks} active` : 'Dry') : '—'}</strong>
                </div>
                <div className="sh-hud-chip">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>Live</span>
                  <strong>{totalCount ? `${liveCount} / ${totalCount}` : '0 / 0'}</strong>
                </div>
              </div>
            </div>

            {editing && selectedRoom && (
              <div className="sh-room-editor" role="region" aria-label="Edit selected room">
                <label htmlFor="sh-room-name-input" className="sh-room-field">
                  <span className="sh-muted">Room name</span>
                  <Input
                    id="sh-room-name-input"
                    type="text"
                    value={selectedRoom.name}
                    onChange={(e) => handleRenameRoom(selectedRoom.id, e.target.value)}
                  />
                </label>
                {(activeLayout?.rooms?.length ?? 0) > 1 && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => handleDeleteRoom(selectedRoom.id)}
                  >
                    Remove room
                  </Button>
                )}
              </div>
            )}

            {mode === 'sandbox' && (
              <div className="sh-voice-dock">
                <form className="sh-voice-form" onSubmit={handleVoiceSubmit}>
                  <label htmlFor="sh-voice-command" className="sr-only">Local voice command</label>
                  <div className="sh-voice-input-wrap">
                    <Mic size={15} className="sh-voice-icon" aria-hidden="true" />
                    <Input
                      id="sh-voice-command"
                      type="text"
                      value={voiceInput}
                      onChange={(e) => setVoiceInput(e.target.value)}
                      placeholder='Ask local Whisper: "Set bedroom to 65"'
                    />
                  </div>
                  <Button type="submit" variant="secondary" size="sm">
                    Run voice
                  </Button>
                </form>

                <div className="sh-voice-chips" aria-label="Sample voice commands">
                  {QUICK_VOICE_PROMPTS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      className="sh-chip-btn"
                      onClick={() => runVoicePrompt(q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>

                {voiceLog && (
                  <div className="sh-voice-reply" role="status">
                    <strong>{voiceLog.reply}</strong>
                    <span className="sh-muted commons-tabular">
                      Local Whisper {voiceLog.sttMs} ms (total {voiceLog.totalMs} ms)
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="sh-side-col">
            {selectedDevice && (
              <section className="sh-card sh-device-card" aria-label="Selected device">
                <div className="sh-device-card-top">
                  <div className={`sh-device-icon-well is-${selectedDevice.state}`}>
                    <CategoryIcon category={selectedDevice.category} size={20} />
                  </div>
                  <div className="sh-device-card-title">
                    <h2>{selectedDevice.name}</h2>
                    <code className="sh-muted sh-mono">{selectedDevice.entity_id}</code>
                  </div>
                  <span className={`sh-state-pill is-${selectedDevice.state}`}>
                    {selectedDevice.state.replace('_', ' ')}
                  </span>
                </div>

                <div className="sh-device-specs commons-tabular">
                  <span>Room <strong>{selectedDevice.room.replace('_', ' ')}</strong></span>
                  <span>Hardware <strong>{selectedDevice.hardware_status}</strong></span>
                  {Object.entries(selectedDevice.attributes || {}).map(([k, v]) => (
                    v != null ? <span key={k}>{k.replace('_', ' ')} <strong>{String(v)}</strong></span> : null
                  ))}
                </div>

                {mode === 'sandbox' && (
                  <div className="sh-device-actions">
                    {selectedDevice.category === 'climate' ? (
                      <div className="sh-thermostat-stepper">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label="Decrease target temperature"
                          onClick={() => handleSandboxPtacStep(selectedDevice.entity_id, -1)}
                        >
                          <Minus size={14} aria-hidden="true" />
                        </Button>
                        <strong className="commons-tabular">
                          Target {selectedDevice.attributes?.target_f ?? 68}°F
                        </strong>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label="Increase target temperature"
                          onClick={() => handleSandboxPtacStep(selectedDevice.entity_id, 1)}
                        >
                          <Plus size={14} aria-hidden="true" />
                        </Button>
                      </div>
                    ) : (
                      ['light', 'plug', 'window', 'leak', 'vacuum', 'media'].includes(selectedDevice.category) && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => handleSandboxDeviceToggle(selectedDevice.entity_id)}
                        >
                          {selectedDevice.category === 'vacuum'
                            ? (selectedDevice.state === 'cleaning' ? 'Return to dock' : 'Start cleaning')
                            : selectedDevice.category === 'window'
                              ? (selectedDevice.state === 'open' ? 'Close window' : 'Open window')
                              : selectedDevice.category === 'leak'
                                ? (selectedDevice.state === 'wet' ? 'Clear leak' : 'Simulate leak')
                                : (selectedDevice.state === 'on' || selectedDevice.state === 'playing' ? 'Turn off' : 'Turn on')}
                        </Button>
                      )
                    )}
                  </div>
                )}
              </section>
            )}

            {mode === 'sandbox' && (
              <section className="sh-card" aria-label="Quick controls">
                <div className="sh-card-head">
                  <h2>Quick controls</h2>
                  <button
                    type="button"
                    className={`sh-seal-toggle ${summary?.sleeve_sealed ? 'is-on' : ''}`}
                    onClick={() => handleSandboxAction('toggle_seal')}
                  >
                    <ShieldCheck size={14} aria-hidden="true" />
                    <span>{summary?.sleeve_sealed ? 'PTAC seal ON ($25)' : 'PTAC seal OFF'}</span>
                  </button>
                </div>

                <div className="sh-tile-grid">
                  {quickTileDevices.map((dev) => {
                    const active = ['on', 'cleaning', 'playing', 'open', 'wet'].includes(dev.state);
                    const alert = dev.state === 'wet';
                    return (
                      <button
                        key={dev.entity_id}
                        type="button"
                        className={`sh-tile ${active ? 'is-active' : ''} ${alert ? 'is-alert' : ''}`}
                        onClick={() => handleSandboxDeviceToggle(dev.entity_id)}
                      >
                        <div className="sh-tile-top">
                          <CategoryIcon category={dev.category} size={16} />
                          <span className="sh-tile-state">{dev.state}</span>
                        </div>
                        <span className="sh-tile-name">{dev.name}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="sh-time-actions">
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => handleSandboxAction('run_day')}
                  >
                    <Play size={14} aria-hidden="true" />
                    Run 24h day
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleSandboxAction('step_hour')}
                  >
                    <Clock size={14} aria-hidden="true" />
                    +1 hour
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => handleSandboxAction('reset')}
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    Reset
                  </Button>
                </div>
              </section>
            )}

            <section className="sh-card">
              <div className="sh-card-head">
                <h2>Activity</h2>
                <span className="sh-muted commons-tabular">{allEvents.length}</span>
              </div>
              <ul className="sh-event-list">
                {shownEvents.length === 0 ? (
                  <li className="sh-muted">No events pushed yet.</li>
                ) : (
                  shownEvents.map((ev, idx) => (
                    <li key={`${ev.ts}-${idx}`} className={`sh-event sh-event-${ev.severity || 'info'}`}>
                      <span className="sh-event-time commons-tabular">{formatTimestamp(ev.ts)}</span>
                      <div className="sh-event-body">
                        <div className="sh-event-title">
                          <strong>{ev.title}</strong>
                          {ev.severity === 'critical' && <span className="sh-badge sh-badge-alert">Alert</span>}
                          {ev.severity === 'warning' && <span className="sh-badge sh-badge-warn">Check</span>}
                        </div>
                        {ev.detail && <div className="sh-muted">{ev.detail}</div>}
                      </div>
                    </li>
                  ))
                )}
              </ul>
              {allEvents.length > MAX_DEFAULT_EVENTS && (
                <div className="sh-more-row">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowAllEvents((v) => !v)}
                  >
                    {showAllEvents ? 'Show fewer' : `Show more (${allEvents.length - MAX_DEFAULT_EVENTS})`}
                  </Button>
                </div>
              )}
            </section>

            {mode === 'live' && user && (
              <section className="sh-card">
                <div className="sh-card-head">
                  <h2>Outbound ingest</h2>
                  <span className="sh-muted sh-mono">
                    {data?.profile?.has_ingest_token ? `${data.profile.ingest_token_prefix}…` : 'No token'}
                  </span>
                </div>
                <div className="sh-token-actions">
                  {!confirming && (
                    <Button
                      type="button"
                      variant={editing ? 'outline' : 'default'}
                      size="sm"
                      onClick={data?.profile?.has_ingest_token ? () => setConfirming('rotate') : handleRotateToken}
                      disabled={busy || !data}
                    >
                      {data?.profile?.has_ingest_token ? 'Rotate token' : 'Generate token'}
                    </Button>
                  )}
                  {data?.profile?.has_ingest_token && !confirming && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setConfirming('revoke')}
                      disabled={busy}
                    >
                      Revoke token
                    </Button>
                  )}
                  {confirming && (
                    <>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        data-agent-confirm="true"
                        onClick={confirming === 'rotate' ? handleRotateToken : handleRevokeToken}
                        disabled={busy}
                      >
                        {confirming === 'rotate' ? 'Confirm rotate' : 'Confirm revoke'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirming(null)}
                      >
                        Cancel
                      </Button>
                    </>
                  )}
                </div>
                {confirming === 'rotate' && (
                  <p className="sh-muted">Your bridge stops until you give it the new token.</p>
                )}
                {mintedToken && (
                  <div className="sh-token-box">
                    <code data-agent-secret="true">{mintedToken}</code>
                    <span className="sh-muted">Shown once. Export as COZY_HOME_INGEST_TOKEN on your home bridge.</span>
                  </div>
                )}
              </section>
            )}
          </div>
        </section>

        <section className="sh-card">
          <div className="sh-card-head">
            <h2>Telemetry</h2>
            <div className="sh-scrubber-wrap">
              {history.length > 1 && (
                <label className="sh-scrubber-label" htmlFor="sh-timeline-scrub">
                  <span className="sh-muted commons-tabular">
                    {isScrubbingHistory
                      ? `History ${formatTimestamp(scrubbedPoint?.ts)}`
                      : `Latest ${formatTimestamp(scrubbedPoint?.ts)}`}
                  </span>
                  <input
                    id="sh-timeline-scrub"
                    type="range"
                    min={0}
                    max={history.length - 1}
                    value={activeCursor}
                    onChange={(e) => setScrubIndex(Number(e.target.value))}
                  />
                </label>
              )}
              {isScrubbingHistory && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setScrubIndex(null)}>
                  Jump to latest
                </Button>
              )}
            </div>
          </div>
          <TelemetryCharts history={history} cursorIndex={activeCursor} />
        </section>

        <section className="sh-card">
          <div className="sh-card-head">
            <h2>Devices</h2>
            <div className="sh-controls">
              <span className="sh-muted commons-tabular">
                {liveCount} live / {Math.max(totalCount - liveCount, 0)} simulated
              </span>
              <SegmentedControl
                aria-label="Hardware status"
                value={filterStatus}
                onValueChange={(next) => setParam('filter', next, 'all')}
              >
                <SegmentedControlItem value="all">All</SegmentedControlItem>
                <SegmentedControlItem value="live">Live</SegmentedControlItem>
                <SegmentedControlItem value="simulated">Sim</SegmentedControlItem>
              </SegmentedControl>
            </div>
          </div>
          <div className="sh-device-table-wrap">
            <table className="sh-device-table">
              <thead>
                <tr>
                  <th>Device</th>
                  <th>Room</th>
                  <th>State</th>
                  <th>Hardware</th>
                </tr>
              </thead>
              <tbody>
                {shownDevices.map((d) => (
                  <tr
                    key={d.entity_id}
                    className={d.entity_id === selectedDevice?.entity_id ? 'is-selected' : ''}
                    tabIndex={0}
                    onClick={() => handleSelectDevice(d.entity_id, true)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectDevice(d.entity_id, true);
                      }
                    }}
                  >
                    <td>
                      <div className="sh-table-device">
                        <CategoryIcon category={d.category} size={15} />
                        <div>
                          <strong>{d.name}</strong>
                          <div className="sh-muted sh-mono">{d.entity_id}</div>
                        </div>
                      </div>
                    </td>
                    <td>{d.room.replace('_', ' ')}</td>
                    <td className="commons-tabular">{d.state.replace('_', ' ')}</td>
                    <td>{d.hardware_status}</td>
                  </tr>
                ))}
                {shownDevices.length === 0 && (
                  <tr>
                    <td colSpan={4} className="sh-muted">No devices match this filter.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {filteredDevices.length > MAX_DEFAULT_DEVICES && (
            <div className="sh-more-row">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowAllDevices((v) => !v)}
              >
                {showAllDevices ? 'Show fewer' : `Show more (${filteredDevices.length - MAX_DEFAULT_DEVICES})`}
              </Button>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
