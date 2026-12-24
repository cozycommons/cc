import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useCozyAuth } from '../auth/useCozyAuth';
import { fetchHomeState, revokeHomeToken, rotateHomeToken, updateHomeProfile } from './smartHomeApi';
import FloorPlanOverlay from './FloorPlanOverlay';
import TelemetryCharts from './TelemetryCharts';
import './smart-home.css';

function formatTimestamp(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function SmartHomeApp() {
  const { loading: authLoading, user, supabase, signIn } = useCozyAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [selectedRoomId, setSelectedRoomId] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draftLayout, setDraftLayout] = useState(null);
  const [draftPins, setDraftPins] = useState({});
  const [mintedToken, setMintedToken] = useState(null);
  const [filterStatus, setFilterStatus] = useState('all'); // all | live | simulated

  const load = useCallback(async () => {
    if (!user) return;
    setError('');
    try {
      const state = await fetchHomeState(supabase);
      setData(state);
    } catch (err) {
      setError(err.message || 'Could not load home state.');
    }
  }, [supabase, user]);

  useEffect(() => {
    if (!user) return undefined;
    load();
    const timer = window.setInterval(load, 15000);
    return () => window.clearInterval(timer);
  }, [load, user]);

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

  const summary = data?.snapshot?.summary ?? null;
  const energy = summary?.energy ?? null;

  function startEditing() {
    setDraftLayout(structuredClone(data?.profile?.layout ?? { rooms: [] }));
    setDraftPins({ ...(data?.profile?.device_pins ?? {}) });
    setEditing(true);
  }

  function cancelEditing() {
    setEditing(false);
    setDraftLayout(null);
    setDraftPins({});
    setSelectedRoomId(null);
  }

  async function saveLayoutAndPins() {
    setBusy(true);
    setError('');
    try {
      const next = await updateHomeProfile(supabase, {
        layout: draftLayout,
        device_pins: draftPins,
      });
      setData(next);
      cancelEditing();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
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
    setDraftLayout((prev) => ({
      ...prev,
      rooms: (prev?.rooms ?? []).map((r) => (r.id === roomId ? { ...r, name } : r)),
    }));
  }

  function handleAddRoom() {
    const id = `room_${Date.now().toString(36)}`;
    setDraftLayout((prev) => ({
      ...prev,
      rooms: [...(prev?.rooms ?? []), { id, name: 'New Room', x: 10, y: 10, w: 22, h: 30 }],
    }));
    setSelectedRoomId(id);
  }

  function handleDeleteRoom(roomId) {
    setDraftLayout((prev) => {
      const remaining = (prev?.rooms ?? []).filter((r) => r.id !== roomId);
      return remaining.length ? { ...prev, rooms: remaining } : prev;
    });
    setSelectedRoomId(null);
  }

  async function handleRotateToken() {
    setBusy(true);
    setError('');
    try {
      const res = await rotateHomeToken(supabase);
      setMintedToken(res.token);
      await load();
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
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (authLoading) {
    return <main className="home-shell"><p role="status">Loading…</p></main>;
  }

  if (!user) {
    return (
      <main className="home-shell home-signin">
        <section className="home-card home-signin-card">
          <h1>Smart Home</h1>
          <p className="home-muted">Sign in with your Google account to view your apartment telemetry.</p>
          <button type="button" className="home-btn home-btn-primary" onClick={signIn}>
            Sign in with Google
          </button>
        </section>
      </main>
    );
  }

  const sourceMode = data?.snapshot?.source_mode ?? 'offline';
  const liveCount = summary?.hardware_live ?? devices.filter((d) => d.hardware_status === 'live').length;
  const totalCount = summary?.hardware_total ?? devices.length;

  return (
    <main className="home-shell">
      <header className="home-header">
        <div className="home-title-group">
          <h1>{data?.profile?.name ?? 'Smart Home'}</h1>
          <span className={`home-badge home-badge-${sourceMode}`}>{sourceMode}</span>
          <span className="home-muted">
            {data?.snapshot?.received_at ? `Updated ${formatTimestamp(data.snapshot.received_at)}` : 'Awaiting outbound push'}
          </span>
        </div>
        <div className="home-controls">
          {!editing ? (
            <button type="button" className="home-btn" onClick={startEditing} disabled={busy || !data}>
              Edit layout
            </button>
          ) : (
            <>
              <button type="button" className="home-btn" onClick={handleAddRoom} disabled={busy}>
                + Room
              </button>
              <button type="button" className="home-btn home-btn-primary" onClick={saveLayoutAndPins} disabled={busy}>
                Save layout
              </button>
              <button type="button" className="home-btn" onClick={cancelEditing} disabled={busy}>
                Cancel
              </button>
            </>
          )}
          <button type="button" className="home-btn" onClick={load} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>

      {error && <p role="alert" className="home-error">{error}</p>}

      <section className="home-metrics" aria-label="Apartment status">
        <div className="home-metric">
          <span className="home-metric-label">Mode</span>
          <strong>{summary?.home_mode ?? '—'}</strong>
          <span className="home-muted">{summary?.anyone_home === false ? 'Away' : summary?.guest_mode ? 'Guest mode' : 'Occupied'}</span>
        </div>
        <div className="home-metric">
          <span className="home-metric-label">Climate</span>
          <strong>{summary ? `${summary.living_room_temp_f}° / ${summary.bedroom_temp_f}°F` : '—'}</strong>
          <span className="home-muted">{summary ? `Out ${summary.outdoor_temp_f}°F` : 'No reading'}</span>
        </div>
        <div className="home-metric">
          <span className="home-metric-label">Air</span>
          <strong>{summary ? `${Math.round(summary.co2_ppm)} ppm` : '—'}</strong>
          <span className="home-muted">{summary ? `RH ${summary.humidity_pct}% · PM2.5 ${summary.pm25_ugm3}` : 'No reading'}</span>
        </div>
        <div className="home-metric">
          <span className="home-metric-label">PTAC Savings</span>
          <strong>{energy ? `${energy.savings_pct}%` : '—'}</strong>
          <span className="home-muted">{energy ? `${energy.saved_kwh} kWh ($${energy.saved_usd})` : 'No baseline'}</span>
        </div>
        <div className="home-metric">
          <span className="home-metric-label">Leaks</span>
          <strong className={summary?.active_leaks ? 'home-text-alert' : ''}>
            {summary ? (summary.active_leaks ? `${summary.active_leaks} ACTIVE` : 'Dry') : '—'}
          </strong>
          <span className="home-muted">Vacuum: {summary?.vacuum_state ?? '—'}</span>
        </div>
        <div className="home-metric">
          <span className="home-metric-label">Hardware</span>
          <strong>{totalCount ? `${liveCount} / ${totalCount}` : '0 / 0'}</strong>
          <span className="home-muted">Live cutover</span>
        </div>
      </section>

      <section className="home-main-grid">
        <div className="home-card">
          <div className="home-card-head">
            <h2>{editing ? 'Apartment layout (drag rooms or pins)' : 'Apartment map'}</h2>
            <div className="home-filter-pills" role="group" aria-label="Filter devices">
              {['all', 'live', 'simulated'].map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`home-pill ${filterStatus === k ? 'is-active' : ''}`}
                  onClick={() => setFilterStatus(k)}
                >
                  {k}
                </button>
              ))}
            </div>
          </div>

          <FloorPlanOverlay
            layout={activeLayout}
            devices={filteredDevices}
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
            <div className="home-room-editor" role="region" aria-label="Edit selected room">
              <label>
                <span className="home-muted">Room name</span>
                <input
                  type="text"
                  value={selectedRoom.name}
                  onChange={(e) => handleRenameRoom(selectedRoom.id, e.target.value)}
                />
              </label>
              {(activeLayout?.rooms?.length ?? 0) > 1 && (
                <button type="button" className="home-btn" onClick={() => handleDeleteRoom(selectedRoom.id)}>
                  Remove room
                </button>
              )}
            </div>
          )}

          {selectedDevice && (
            <div className="home-inspector" role="region" aria-label="Selected device">
              <div>
                <strong>{selectedDevice.name}</strong>
                <span className="home-muted"> · {selectedDevice.entity_id}</span>
              </div>
              <div className="home-inspector-meta">
                <span className={`home-badge home-badge-${selectedDevice.hardware_status}`}>
                  {selectedDevice.hardware_status}
                </span>
                <span>State: <strong>{selectedDevice.state}</strong></span>
                <span className="home-muted">Pin: {selectedDevice.x_pct}%, {selectedDevice.y_pct}%</span>
                {Object.entries(selectedDevice.attributes || {}).map(([k, v]) => (
                  v != null ? <span key={k} className="home-muted">{k}: {String(v)}</span> : null
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="home-side-col">
          <section className="home-card">
            <div className="home-card-head">
              <h2>Automation feed</h2>
              <span className="home-muted">{(data?.snapshot?.events ?? []).length}</span>
            </div>
            <ul className="home-event-list">
              {(data?.snapshot?.events ?? []).length === 0 ? (
                <li className="home-muted">No events pushed yet.</li>
              ) : (
                [...(data?.snapshot?.events ?? [])].reverse().slice(0, 14).map((ev, idx) => (
                  <li key={`${ev.ts}-${idx}`} className={`home-event home-event-${ev.severity || 'info'}`}>
                    <span className="home-event-time">{formatTimestamp(ev.ts)}</span>
                    <div>
                      <strong>{ev.title}</strong>
                      {ev.detail && <div className="home-muted">{ev.detail}</div>}
                    </div>
                  </li>
                ))
              )}
            </ul>
          </section>

          <section className="home-card">
            <div className="home-card-head">
              <h2>Outbound ingest</h2>
              <span className="home-muted">
                {data?.profile?.has_ingest_token ? `Token ${data.profile.ingest_token_prefix}…` : 'No token'}
              </span>
            </div>
            <div className="home-token-actions">
              <button type="button" className="home-btn home-btn-primary" onClick={handleRotateToken} disabled={busy}>
                {data?.profile?.has_ingest_token ? 'Rotate token' : 'Generate token'}
              </button>
              {data?.profile?.has_ingest_token && (
                <button type="button" className="home-btn" onClick={handleRevokeToken} disabled={busy}>
                  Revoke
                </button>
              )}
            </div>
            {mintedToken && (
              <div className="home-token-box">
                <code>{mintedToken}</code>
                <span className="home-muted">Shown once. Export as COZY_HOME_INGEST_TOKEN on your home bridge.</span>
              </div>
            )}
          </section>
        </div>
      </section>

      <section className="home-card">
        <div className="home-card-head">
          <h2>Telemetry</h2>
          <span className="home-muted">24h window</span>
        </div>
        <TelemetryCharts history={data?.snapshot?.history} />
      </section>

      <section className="home-card">
        <div className="home-card-head">
          <h2>Devices</h2>
          <span className="home-muted">{liveCount} live · {Math.max(totalCount - liveCount, 0)} simulated</span>
        </div>
        <div className="home-device-table-wrap">
          <table className="home-device-table">
            <thead>
              <tr>
                <th>Device</th>
                <th>Room</th>
                <th>State</th>
                <th>Hardware</th>
              </tr>
            </thead>
            <tbody>
              {filteredDevices.map((d) => (
                <tr
                  key={d.entity_id}
                  className={d.entity_id === selectedId ? 'is-selected' : ''}
                  onClick={() => setSelectedId(d.entity_id)}
                >
                  <td>
                    <strong>{d.name}</strong>
                    <div className="home-muted home-mono">{d.entity_id}</div>
                  </td>
                  <td>{d.room.replace('_', ' ')}</td>
                  <td>{d.state}</td>
                  <td>
                    <span className={`home-badge home-badge-${d.hardware_status}`}>{d.hardware_status}</span>
                  </td>
                </tr>
              ))}
              {filteredDevices.length === 0 && (
                <tr>
                  <td colSpan={4} className="home-muted">No devices in snapshot yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
