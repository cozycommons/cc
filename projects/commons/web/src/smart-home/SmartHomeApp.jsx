import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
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
} from './sandboxEngine';
import FloorPlanOverlay from './FloorPlanOverlay';
import TelemetryCharts from './TelemetryCharts';
import '../design/commons-theme.css';
import './smart-home.css';

const VALID_LAYERS = new Set(['all', 'climate', 'lighting', 'air', 'cutover']);
const VALID_FILTERS = new Set(['all', 'live', 'simulated']);
const MAX_DEFAULT_EVENTS = 10;
const MAX_DEFAULT_DEVICES = 12;

const SANDBOX_ACTIONS = [
  { id: 'work', label: 'Work' },
  { id: 'leave', label: 'Leave (+10m)' },
  { id: 'arrive', label: 'Arrive' },
  { id: 'cook', label: 'Cook dinner' },
  { id: 'movie', label: 'Movie' },
  { id: 'goodnight', label: 'Goodnight' },
  { id: 'toggle_window', label: 'Living window' },
  { id: 'toggle_leak', label: 'Kitchen leak' },
  { id: 'toggle_seal', label: 'PTAC seal ($25)' },
  { id: 'step_hour', label: '+1 hour' },
  { id: 'run_day', label: 'Run 24h day' },
  { id: 'reset', label: 'Reset' },
];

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

export default function SmartHomeApp() {
  const { loading: authLoading, user, supabase, signIn } = useCozyAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const rawMode = searchParams.get('mode');
  const mode = rawMode === 'sandbox' ? 'sandbox' : 'live';
  const rawLayer = searchParams.get('layer');
  const layer = VALID_LAYERS.has(rawLayer) ? rawLayer : 'all';
  const rawFilter = searchParams.get('filter');
  const filterStatus = VALID_FILTERS.has(rawFilter) ? rawFilter : 'all';

  const [liveData, setLiveData] = useState(null);
  const [sandboxSim, setSandboxSim] = useState(() => createSandboxSim());
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const [selectedId, setSelectedId] = useState(null);
  const [selectedRoomId, setSelectedRoomId] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draftLayout, setDraftLayout] = useState(null);
  const [draftPins, setDraftPins] = useState({});
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);

  const [mintedToken, setMintedToken] = useState(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [voiceInput, setVoiceInput] = useState('');
  const [voiceLog, setVoiceLog] = useState(null);
  const [scrubIndex, setScrubIndex] = useState(null);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [showAllDevices, setShowAllDevices] = useState(false);

  const importInputRef = useRef(null);

  useEffect(() => registerPageAgent(), []);

  const setParam = useCallback((key, value, defaultValue) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === defaultValue) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const loadLive = useCallback(async () => {
    if (!user) return;
    setError('');
    try {
      const state = await fetchHomeState(supabase);
      setLiveData(state);
    } catch (err) {
      setError(err.message || 'Could not load home state.');
    }
  }, [supabase, user]);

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
    () => devices.find((d) => d.entity_id === selectedId) ?? null,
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

  function cancelEditing() {
    setEditing(false);
    setDraftLayout(null);
    setDraftPins({});
    setUndoStack([]);
    setRedoStack([]);
    setSelectedRoomId(null);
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
    try {
      const next = await updateHomeProfile(supabase, {
        layout: draftLayout,
        device_pins: draftPins,
      });
      setLiveData(next);
      setStatusMessage('Saved apartment layout.');
      cancelEditing();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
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

  function handleVoiceSubmit(event) {
    event.preventDefault();
    const res = runSandboxVoice(sandboxSim, voiceInput);
    setSandboxSim(res.nextSim);
    setVoiceLog({ prompt: voiceInput.trim(), reply: res.reply, sttMs: res.sttMs, totalMs: res.totalMs });
    setScrubIndex(null);
    setVoiceInput('');
  }

  async function handleRotateToken() {
    setBusy(true);
    setError('');
    setConfirmRevoke(false);
    try {
      const res = await rotateHomeToken(supabase);
      setMintedToken(res.token);
      setStatusMessage('Generated new ingest token.');
      await loadLive();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeToken() {
    setBusy(true);
    setError('');
    try {
      await revokeHomeToken(supabase);
      setMintedToken(null);
      setConfirmRevoke(false);
      setStatusMessage('Revoked ingest token.');
      await loadLive();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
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
              Sign in with your Google account to view your apartment telemetry, or test the 1-bedroom sandbox locally.
            </p>
            <div className="sh-signin-actions">
              <Button type="button" variant="default" onClick={signIn}>
                Sign in with Google
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => setParam('mode', 'sandbox', 'live')}
              >
                Open 1-bed sandbox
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
                setParam('mode', next, 'live');
              }}
            >
              <SegmentedControlItem value="live">Live</SegmentedControlItem>
              <SegmentedControlItem value="sandbox">Sandbox</SegmentedControlItem>
            </SegmentedControl>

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

        <section className="sh-metrics commons-tabular" aria-label="Apartment status">
          <div className="sh-metric">
            <span className="sh-metric-label">Mode</span>
            <strong>{summary?.home_mode ?? '—'}</strong>
            <span className="sh-muted">
              {summary?.anyone_home === false ? 'Away' : summary?.guest_mode ? 'Guest' : 'Occupied'}
            </span>
          </div>
          <div className="sh-metric">
            <span className="sh-metric-label">Climate</span>
            <strong>
              {activeLivingF != null ? `${activeLivingF}° / ${activeBedF}°F` : '—'}
            </strong>
            <span className="sh-muted">
              {activeOutF != null ? `Out ${activeOutF}°F` : 'No reading'}
            </span>
          </div>
          <div className="sh-metric">
            <span className="sh-metric-label">Air</span>
            <strong className={hasAirException ? 'sh-text-alert' : ''}>
              {activeCo2 != null ? `${Math.round(activeCo2)} ppm` : '—'}
            </strong>
            <span className="sh-muted">
              {activeRh != null ? `RH ${activeRh}%  PM2.5 ${activePm25}` : 'No reading'}
            </span>
          </div>
          <div className="sh-metric">
            <span className="sh-metric-label">PTAC savings</span>
            <strong>{energy ? `${energy.savings_pct}%` : '—'}</strong>
            <span className="sh-muted">
              {energy ? `${energy.saved_kwh} kWh ($${Number(energy.saved_usd).toFixed(2)})` : 'No baseline'}
            </span>
          </div>
          <div className="sh-metric">
            <span className="sh-metric-label">Leaks</span>
            <strong className={summary?.active_leaks ? 'sh-text-alert' : ''}>
              {summary ? (summary.active_leaks ? `${summary.active_leaks} active` : 'Dry') : '—'}
            </strong>
            <span className="sh-muted">Vacuum {summary?.vacuum_state ?? '—'}</span>
          </div>
          <div className="sh-metric">
            <span className="sh-metric-label">Hardware</span>
            <strong>{totalCount ? `${liveCount} / ${totalCount}` : '0 / 0'}</strong>
            <span className="sh-muted">Live cutover</span>
          </div>
        </section>

        {mode === 'sandbox' && (
          <section className="sh-card sh-sandbox-panel" aria-label="Sandbox controls">
            <div className="sh-sandbox-row">
              <div className="sh-scenario-buttons" role="group" aria-label="Apartment scenarios">
                {SANDBOX_ACTIONS.map((act) => (
                  <Button
                    key={act.id}
                    type="button"
                    variant={act.id === 'run_day' ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => handleSandboxAction(act.id)}
                  >
                    {act.label}
                  </Button>
                ))}
              </div>
              <form className="sh-voice-form" onSubmit={handleVoiceSubmit}>
                <label htmlFor="sh-voice-command" className="sr-only">Local voice command</label>
                <Input
                  id="sh-voice-command"
                  type="text"
                  value={voiceInput}
                  onChange={(e) => setVoiceInput(e.target.value)}
                  placeholder='Try "Set bedroom to 66"'
                />
                <Button type="submit" variant="secondary" size="sm">
                  Run voice
                </Button>
              </form>
            </div>
            {voiceLog && (
              <div className="sh-voice-reply" role="status">
                <strong>{voiceLog.reply}</strong>
                <span className="sh-muted commons-tabular">
                  Local Whisper {voiceLog.sttMs} ms (total {voiceLog.totalMs} ms)
                </span>
              </div>
            )}
          </section>
        )}

        <section className="sh-main-grid">
          <div className="sh-card">
            <div className="sh-card-head">
              <h2>{editing ? 'Edit apartment layout' : 'Apartment map'}</h2>
              <div className="sh-map-controls">
                <SegmentedControl
                  aria-label="Map layer"
                  value={layer}
                  onValueChange={(next) => setParam('layer', next, 'all')}
                >
                  <SegmentedControlItem value="all">All</SegmentedControlItem>
                  <SegmentedControlItem value="climate">Climate</SegmentedControlItem>
                  <SegmentedControlItem value="lighting">Lighting</SegmentedControlItem>
                  <SegmentedControlItem value="air">Air</SegmentedControlItem>
                  <SegmentedControlItem value="cutover">Cutover</SegmentedControlItem>
                </SegmentedControl>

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

            <FloorPlanOverlay
              layout={activeLayout}
              devices={filteredDevices}
              roomSummary={roomSummary}
              layer={layer}
              selectedId={selectedId}
              onSelect={setSelectedId}
              editing={editing}
              onMovePin={handleMovePin}
              onMoveRoom={handleMoveRoom}
              onResizeRoom={handleResizeRoom}
              selectedRoomId={selectedRoomId}
              onSelectRoom={setSelectedRoomId}
            />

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

            {selectedDevice && (
              <div className="sh-inspector" role="region" aria-label="Selected device">
                <div className="sh-inspector-head">
                  <strong>{selectedDevice.name}</strong>
                  <code className="sh-muted">{selectedDevice.entity_id}</code>
                </div>
                <div className="sh-inspector-meta commons-tabular">
                  <span>State <strong>{selectedDevice.state}</strong></span>
                  <span>Hardware <strong>{selectedDevice.hardware_status}</strong></span>
                  <span className="sh-muted">Pin {selectedDevice.x_pct}%, {selectedDevice.y_pct}%</span>
                  {Object.entries(selectedDevice.attributes || {}).map(([k, v]) => (
                    v != null ? <span key={k} className="sh-muted">{k} {String(v)}</span> : null
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="sh-side-col">
            <section className="sh-card">
              <div className="sh-card-head">
                <h2>Automation feed</h2>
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
                  <Button
                    type="button"
                    variant={editing ? 'outline' : 'default'}
                    size="sm"
                    onClick={handleRotateToken}
                    disabled={busy}
                  >
                    {data?.profile?.has_ingest_token ? 'Rotate token' : 'Generate token'}
                  </Button>
                  {data?.profile?.has_ingest_token && !confirmRevoke && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setConfirmRevoke(true)}
                      disabled={busy}
                    >
                      Revoke token
                    </Button>
                  )}
                  {confirmRevoke && (
                    <>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        data-agent-confirm="true"
                        onClick={handleRevokeToken}
                        disabled={busy}
                      >
                        Confirm revoke
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmRevoke(false)}
                      >
                        Cancel
                      </Button>
                    </>
                  )}
                </div>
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
            <span className="sh-muted commons-tabular">
              {liveCount} live / {Math.max(totalCount - liveCount, 0)} simulated
            </span>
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
                    className={d.entity_id === selectedId ? 'is-selected' : ''}
                    tabIndex={0}
                    onClick={() => setSelectedId(d.entity_id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedId(d.entity_id);
                      }
                    }}
                  >
                    <td>
                      <strong>{d.name}</strong>
                      <div className="sh-muted sh-mono">{d.entity_id}</div>
                    </td>
                    <td>{d.room.replace('_', ' ')}</td>
                    <td className="commons-tabular">{d.state}</td>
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
