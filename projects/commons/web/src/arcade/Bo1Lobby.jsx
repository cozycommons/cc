import React, { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import './halo-lobby.css';

const CLIENT_URL_STORAGE_KEY = 'arcade.bo1.client_url';

const DEFAULT_META = {
  game: 'bo1',
  subnet: '10.36.0.0/24',
  frame_header_bytes: 12,
  max_datagram_bytes: 4096,
  max_rooms: 16,
  modes: [
    { id: 'zm', label: 'Zombies', max_players: 4, default_map: 'zombie_theater' },
    { id: 'mp', label: 'Multiplayer', max_players: 18, default_map: 'mp_nuked' },
  ],
  maps: [
    { id: 'zombie_theater', label: 'Kino der Toten', mode: 'zm', gametypes: ['zclassic'] },
    { id: 'zombie_pentagon', label: 'Five', mode: 'zm', gametypes: ['zclassic'] },
    { id: 'zombietron', label: 'Dead Ops Arcade', mode: 'zm', gametypes: ['zdoa'] },
    { id: 'mp_nuked', label: 'Nuketown', mode: 'mp', gametypes: ['tdm', 'dm', 'dom', 'sd', 'ctf'] },
    { id: 'mp_firingrange', label: 'Firing Range', mode: 'mp', gametypes: ['tdm', 'dm', 'dom', 'sd', 'ctf'] },
  ],
  gametypes: [
    { id: 'zclassic', label: 'Classic Zombies' },
    { id: 'zdoa', label: 'Dead Ops Arcade' },
    { id: 'tdm', label: 'Team Deathmatch' },
    { id: 'dm', label: 'Free-for-All' },
    { id: 'dom', label: 'Domination' },
    { id: 'sd', label: 'Search & Destroy' },
    { id: 'ctf', label: 'Capture the Flag' },
  ],
  client_url: '/arcade/bo1/web/',
  client_urls: { zm: '/arcade/bo1/web/', mp: '/arcade/bo1/web/' },
};

const DEFAULT_DRAFT = {
  mode: 'zm',
  map: 'zombie_theater',
  gametype: 'zclassic',
  max_players: 4,
};

function modeInfo(meta, modeId) {
  return (meta.modes || DEFAULT_META.modes).find((m) => m.id === modeId) || DEFAULT_META.modes[0];
}

function mapsForMode(meta, modeId) {
  return (meta.maps || DEFAULT_META.maps).filter((m) => m.mode === modeId);
}

function gametypesForMap(meta, mapId) {
  const entry = (meta.maps || DEFAULT_META.maps).find((m) => m.id === mapId);
  return entry?.gametypes || ['zclassic'];
}

function snapSettings(meta, settings, patch) {
  const next = { ...settings, ...patch };
  const modeChanged = patch.mode !== undefined && patch.mode !== settings.mode;
  const info = modeInfo(meta, next.mode);
  const maps = mapsForMode(meta, info.id);
  const validMap = maps.some((m) => m.id === next.map);
  const map = validMap ? next.map : (info.default_map || maps[0]?.id || 'zombie_theater');
  const gametypes = gametypesForMap(meta, map);
  const gametype = gametypes.includes(next.gametype) ? next.gametype : gametypes[0];
  const cap = info.max_players;
  const rawMax = modeChanged && patch.max_players === undefined ? cap : Number(next.max_players || cap);
  const max_players = Math.max(2, Math.min(cap, rawMax));
  return { mode: info.id, map, gametype, max_players };
}

function playerCountOptions(cap) {
  const counts = [];
  for (let n = 2; n <= cap; n += 1) counts.push(n);
  return counts;
}

function loadSavedClientUrl() {
  try {
    return localStorage.getItem(CLIENT_URL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function buildBo1LaunchUrl(baseUrl, { roomCode, wsUrl, mode, fridge = null, apiOrigin = '' }) {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return null;
  let target;
  try {
    target = new URL(trimmed, apiOrigin || window.location.origin);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
  target.searchParams.set('room', roomCode);
  target.searchParams.set('ws', wsUrl);
  target.searchParams.set('net_cozy_relay_url', wsUrl);
  target.searchParams.set('mode', mode);
  target.searchParams.set('autostart', '1');
  if (fridge?.token && fridge?.game_url) {
    const hash = new URLSearchParams();
    hash.set('fridge_token', fridge.token);
    hash.set('web_game_url', fridge.game_url);
    if (fridge.update_url) hash.set('web_update_url', fridge.update_url);
    target.hash = hash.toString();
  }
  return target.toString();
}

function ByoAssetNotice({ fridgeStatus = null, signedIn = false }) {
  const labels = Array.isArray(fridgeStatus?.libraries)
    ? fridgeStatus.libraries.map((lib) => String(lib?.label || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const hasGame = labels.some((l) => l === 'bo1-game' || l === 'bo1-360' || l === 'bo1');
  const hasTu11 = labels.some((l) => l === 'bo1-tu11' || l === 'bo1-360');

  return (
    <section className="halo-card" aria-label="Cozy Fridge and BO1 launch architecture">
      <h2>Cozy Fridge Streaming · Local Native Windows · Browser WebGPU</h2>
      <p>
        Cozy Commons hosts zero copyrighted Call of Duty game files. Play using your own private{' '}
        <strong>Cozy Fridge</strong> libraries (<code>bo1-game</code> + <code>bo1-tu11</code>, streamed on demand in
        8 MiB chunks), run <strong>Local Native Windows</strong> (<code>bo1zm.exe</code> with 4P split-screen via{' '}
        <code>cozy_bo1.py sync</code>), or launch straight into <strong>Browser WebGPU</strong> (with drag-and-drop
        local browser OPFS fallback for your Xbox 360 ISO + TU11).
      </p>
      {signedIn && (
        <div className="halo-pill-row" aria-label="Cozy Fridge readiness">
          {fridgeStatus === null ? (
            <span className="halo-pill"><span className="halo-dot" />Checking Cozy Fridge…</span>
          ) : fridgeStatus.ready ? (
            <>
              <span className="halo-pill"><span className="halo-dot ok" />Cozy Fridge Ready</span>
              <span className="halo-pill">
                <span className={`halo-dot ${hasGame ? 'ok' : ''}`} />
                bo1-game: {hasGame ? 'ready' : 'missing'}
              </span>
              <span className="halo-pill">
                <span className={`halo-dot ${hasTu11 ? 'ok' : ''}`} />
                bo1-tu11: {hasTu11 ? 'ready' : 'not found'}
              </span>
            </>
          ) : (
            <span className="halo-pill">
              <span className="halo-dot" />
              Cozy Fridge: Not frozen yet (bo1-game + bo1-tu11) — OPFS drag-and-drop fallback available
            </span>
          )}
        </div>
      )}
    </section>
  );
}

function SettingsFields({ meta, settings, disabled, onChange }) {
  const info = modeInfo(meta, settings.mode);
  const maps = mapsForMode(meta, settings.mode);
  const gametypes = gametypesForMap(meta, settings.map);
  const gametypeLabel = (id) => (meta.gametypes || DEFAULT_META.gametypes).find((g) => g.id === id)?.label || id;
  const change = (patch) => onChange(snapSettings(meta, settings, patch));

  return (
    <div className="halo-fields">
      <label>Mode
        <select
          className="halo-select"
          value={settings.mode}
          disabled={disabled}
          onChange={(e) => change({ mode: e.target.value })}
        >
          {(meta.modes || DEFAULT_META.modes).map((m) => (
            <option key={m.id} value={m.id}>{m.label} (max {m.max_players})</option>
          ))}
        </select>
      </label>
      <label>Map
        <select
          className="halo-select"
          value={settings.map}
          disabled={disabled}
          onChange={(e) => change({ map: e.target.value })}
        >
          {maps.map((m) => (
            <option key={m.id} value={m.id}>{m.label}</option>
          ))}
        </select>
      </label>
      <label>Gametype
        <select
          className="halo-select"
          value={settings.gametype}
          disabled={disabled}
          onChange={(e) => change({ gametype: e.target.value })}
        >
          {gametypes.map((id) => (
            <option key={id} value={id}>{gametypeLabel(id)}</option>
          ))}
        </select>
      </label>
      <label>Max Players
        <select
          className="halo-select"
          value={settings.max_players}
          disabled={disabled}
          onChange={(e) => change({ max_players: Number(e.target.value) })}
        >
          {playerCountOptions(info.max_players).map((n) => (
            <option key={n} value={n}>{n} players</option>
          ))}
        </select>
      </label>
    </div>
  );
}

export default function Bo1Lobby({
  navigateTo = (url) => window.location.assign(url),
  clientUrl = '',
}) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const route = useLocation();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const signInHref = '/account?next=' + encodeURIComponent(route.pathname + route.search);

  const [session, setSession] = useState(undefined);
  const [meta, setMeta] = useState(DEFAULT_META);
  const [rooms, setRooms] = useState([]);
  const [fridgeStatus, setFridgeStatus] = useState(null);
  const [modeFilter, setModeFilter] = useState('all');
  const [room, setRoom] = useState(null);
  const [draft, setDraft] = useState(DEFAULT_DRAFT);
  const [joinCode, setJoinCode] = useState('');
  const [customClientUrl, setCustomClientUrl] = useState(loadSavedClientUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!supabase) { setSession(null); return undefined; }
    supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) setSession(data?.session?.user?.is_anonymous ? null : data?.session ?? null);
    }).catch(() => { if (!cancelled) setSession(null); });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_e, value) => {
      if (!cancelled) setSession(value?.user?.is_anonymous ? null : value ?? null);
    });
    return () => { cancelled = true; subscription.unsubscribe(); };
  }, [supabase]);

  const request = useCallback(async (path, method = 'GET', body) => {
    const { data } = await supabase.auth.getSession();
    if (!data?.session?.access_token) throw new Error('Sign in with Cozy Commons to play Black Ops 1.');
    const resp = await fetch(`${api}/arcade/${path}`, {
      method,
      headers: {
        Authorization: 'Bearer ' + data.session.access_token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Request failed.');
    return payload;
  }, [api, supabase]);

  useEffect(() => {
    if (!session) return undefined;
    let cancelled = false;
    const refresh = async () => {
      try {
        const [m, list] = await Promise.all([request('bo1/meta'), request('bo1/rooms')]);
        if (cancelled) return;
        setMeta(m);
        setRooms(list.rooms || []);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    };
    refresh();
    if (code) return () => { cancelled = true; };
    const id = setInterval(refresh, 4000);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  useEffect(() => {
    if (!session) { setFridgeStatus(null); return undefined; }
    let cancelled = false;
    request('bo1/fridge/status')
      .then((data) => { if (!cancelled) setFridgeStatus(data); })
      .catch(() => { if (!cancelled) setFridgeStatus({ ready: false, reason: 'unavailable' }); });
    return () => { cancelled = true; };
  }, [session, request]);

  useEffect(() => {
    if (!session || !code) { setRoom(null); return undefined; }
    let cancelled = false;
    let id = null;
    const poll = async () => {
      try {
        const state = await request(`bo1/rooms/${encodeURIComponent(code)}`);
        if (cancelled) return;
        setRoom(state);
        setError('');
      } catch (err) {
        if (cancelled) return;
        setError(err.message);
        setRoom(null);
        clearInterval(id);
      }
    };
    poll();
    id = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  const roomPath = (suffix = '') => `bo1/rooms/${encodeURIComponent(room.code)}${suffix}`;

  async function run(action) {
    setBusy(true); setError('');
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const createRoom = () => run(async () => {
    const created = await request('bo1/rooms', 'POST', draft);
    navigate(`/arcade/bo1/${created.code}`);
  });

  const updateSettings = (patch) => run(async () => {
    const next = await request(roomPath(), 'PATCH', patch);
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const toggleReady = () => run(async () => {
    const me = room.members.find((m) => m.user_id === session?.user?.id);
    const next = await request(roomPath('/ready'), 'POST', { ready: !me?.ready });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const startMatch = () => run(async () => {
    const next = await request(roomPath('/start'), 'POST');
    setRoom((prev) => ({ ...prev, ...next }));
    setToast('Room marked In Match. Launch BO1 and host or join via System Link.');
  });

  const kick = (userId, ban) => run(async () => {
    const next = await request(roomPath('/kick'), 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const leaveRoom = () => run(async () => {
    await request(roomPath(room.is_host ? '/close' : '/leave'), 'POST').catch(() => {});
    navigate('/arcade/bo1');
  });

  function resolvedClientUrl(mode) {
    const envUrl = import.meta.env?.VITE_BO1_CLIENT_URL || '';
    const metaModeUrl = meta.client_urls?.[mode] || meta.client_url || '';
    return clientUrl || customClientUrl.trim() || metaModeUrl || envUrl;
  }

  function updateCustomClientUrl(value) {
    setCustomClientUrl(value);
    try { localStorage.setItem(CLIENT_URL_STORAGE_KEY, value); } catch { /* ignore */ }
  }

  async function launchInBrowser() {
    if (!room?.relay?.url) return;
    const base = resolvedClientUrl(room.settings.mode);
    const target = buildBo1LaunchUrl(base, {
      roomCode: room.code,
      wsUrl: room.relay.url,
      mode: room.settings.mode,
      fridge: room.fridge || null,
      apiOrigin: api,
    });
    if (!target) {
      setError('Configure a valid BO1 Browser Client URL (https:// or localhost) before launching.');
      return;
    }
    setError('');
    if (fridgeStatus?.ready) await queueMapFiles().catch(() => null);
    navigateTo(target);
  }

  const queueMapFiles = () => request('bo1/fridge/warm', 'POST', {
    mode: room.settings.mode,
    map: room.settings.map,
  });

  const warmFridge = () => run(async () => {
    const res = await queueMapFiles();
    setToast(`Pre-warming ${res.queued_members} Fridge chunks for ${room.settings.map_label}.`);
  });

  function copyNativeSyncCommand() {
    if (!room?.fridge?.token || !room?.fridge?.game_url) return;
    const base = room.fridge.game_url.replace(/\/game\/$/, '');
    const cmd = `py -I tools/cozy_bo1.py sync --fridge-url ${base} --token ${room.fridge.token} --out C:\\Users\\Matt\\bo1-data --mode ${room.settings.mode} --map ${room.settings.map}`;
    copyText(cmd, 'Native Fridge sync command copied.');
  }

  async function copyText(text, done) {
    try {
      await navigator.clipboard.writeText(text);
      setToast(done);
    } catch {
      setToast(text);
    }
  }

  function joinByCode(event) {
    event.preventDefault();
    const trimmed = joinCode.trim().toLowerCase();
    if (trimmed) navigate(`/arcade/bo1/${encodeURIComponent(trimmed)}`);
  }

  const userId = session?.user?.id;
  const me = room?.members.find((m) => m.user_id === userId);
  const filteredRooms = modeFilter === 'all' ? rooms : rooms.filter((r) => r.mode === modeFilter);
  const activeClientUrl = room ? resolvedClientUrl(room.settings.mode) : resolvedClientUrl(draft.mode);

  return (
    <main className="halo-lobby-page">
      <header className="halo-lobby-bar">
        <div className="halo-lobby-wrap halo-lobby-bar-inner">
          <div className="halo-lobby-brand">
            <Link to="/arcade" className="halo-btn">← All Games</Link>
            <span>Cozy Black Ops 1 System Link</span>
          </div>
          {code && (
            <div className="halo-lobby-actions">
              <Link to="/arcade/bo1" className="halo-btn">All BO1 Rooms</Link>
            </div>
          )}
        </div>
      </header>

      <div className="halo-lobby-wrap">
        <section className="halo-hero">
          <span className="halo-eyebrow">Cozy Commons · Xbox 360 · Cozy Fridge · WebGPU · Native</span>
          <h1>CALL OF DUTY: BLACK OPS (BO1)</h1>
          <div className="halo-pill-row">
            <span className="halo-pill"><span className="halo-dot ok" />Zombies (4P · Native Split-Screen) · Multiplayer (18P)</span>
            <span className="halo-pill"><span className="halo-dot ice" />Cozy Fridge 8 MiB Streaming · 12-Byte System Link Relay ({meta.subnet || '10.36.0.0/24'})</span>
          </div>
        </section>

        {error && <div className="halo-error" role="alert">{error}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening Black Ops 1 lobby…</p></section>
        ) : !session ? (
          <div className="halo-grid">
            <section className="halo-card halo-card-live">
              <h2>Sign in to play Black Ops 1 System Link</h2>
              <p>BO1 Zombies and Multiplayer rooms and the System Link WebSocket relay are for signed-in Cozy Commons members.</p>
              <div><a href={signInHref} className="halo-btn halo-btn-primary">Sign in with Cozy Commons</a></div>
            </section>
            <ByoAssetNotice signedIn={false} />
          </div>
        ) : !code ? (
          <div style={{ display: 'grid', gap: '16px' }}>
            <ByoAssetNotice fridgeStatus={fridgeStatus} signedIn />
            <div className="halo-grid">
              <section className="halo-card halo-card-live">
                <h2>Create a BO1 Room</h2>
                <p>Choose Zombies (max 4) or Multiplayer (max 18), pick a map, and invite friends onto the same virtual System Link LAN.</p>
                <SettingsFields meta={meta} settings={draft} disabled={busy} onChange={(next) => setDraft(next)} />
                <div className="halo-lobby-actions">
                  <button type="button" className="halo-btn halo-btn-primary" onClick={createRoom} disabled={busy}>
                    {busy ? 'Creating…' : `Open ${modeInfo(meta, draft.mode).label} Room`}
                  </button>
                </div>
                <form className="halo-lobby-actions" onSubmit={joinByCode}>
                  <input
                    className="halo-select"
                    aria-label="Room code"
                    placeholder="Room code (e.g. zm-a1b2c3)"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value)}
                  />
                  <button type="submit" className="halo-btn">Join by Code</button>
                </form>
              </section>

              <section className="halo-card">
                <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                  <h2>Active Rooms</h2>
                  <div className="halo-lobby-actions" role="group" aria-label="Filter rooms by mode">
                    {[['all', 'All'], ['zm', 'Zombies'], ['mp', 'MP']].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className={`halo-btn ${modeFilter === id ? 'halo-btn-primary' : ''}`}
                        aria-pressed={modeFilter === id}
                        onClick={() => setModeFilter(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {filteredRooms.length === 0 ? (
                  <p>No active Black Ops 1 rooms yet. Open a Zombies or Multiplayer room and share the link.</p>
                ) : (
                  <ul className="halo-roster">
                    {filteredRooms.map((r) => (
                      <li key={r.code}>
                        <div>
                          <strong>
                            {r.settings.mode_label} · {r.settings.map_label} · {r.settings.gametype_label}
                          </strong>
                          <p>
                            <code>{r.code}</code> · {r.member_count}/{r.max_players} players ({r.peer_count} live on relay) ·{' '}
                            {r.status === 'in_progress' ? 'In Match' : 'Waiting'}
                          </p>
                        </div>
                        <Link to={`/arcade/bo1/${r.code}`} className="halo-btn halo-btn-primary">Enter Room</Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </div>
        ) : !room ? (
          <section className="halo-card">
            <p>Joining room <code>{code}</code>…</p>
            <Link to="/arcade/bo1" className="halo-btn">Back to rooms</Link>
          </section>
        ) : (
          <div style={{ display: 'grid', gap: '16px' }}>
            <ByoAssetNotice fridgeStatus={fridgeStatus} signedIn />
            <div className="halo-grid">
              <section className={`halo-card ${room.status === 'in_progress' ? 'halo-card-live' : ''}`}>
                <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                  <h2>
                    {room.settings.mode_label} {room.status === 'in_progress' ? 'In Match' : 'Lobby'} · <code>{room.code}</code>
                  </h2>
                  <div className="halo-lobby-actions">
                    <button
                      type="button"
                      className="halo-btn halo-btn-gold"
                      onClick={() => copyText(`${window.location.origin}/arcade/bo1/${room.code}`, 'Invite link copied.')}
                    >
                      Copy Invite Link
                    </button>
                    <button
                      type="button"
                      className="halo-btn"
                      onClick={() => copyText(room.code, 'Room code copied.')}
                    >
                      Copy Code
                    </button>
                  </div>
                </div>
                <p>
                  Relay: <code>{room.relay?.base_url || 'pending'}</code> · Subnet <code>{room.subnet}</code> ·{' '}
                  <strong>{room.peer_count}</strong> live console{room.peer_count === 1 ? '' : 's'} connected
                </p>
                <SettingsFields
                  meta={meta}
                  settings={room.settings}
                  disabled={!room.is_host || busy}
                  onChange={updateSettings}
                />
                {!clientUrl && !meta.client_urls?.[room.settings.mode] && !meta.client_url && !import.meta.env?.VITE_BO1_CLIENT_URL && (
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: '#9eb6cf' }}>
                    BO1 Browser Client URL (optional override when server BO1_CLIENT_URL is unset)
                    <input
                      className="halo-select"
                      type="url"
                      aria-label="BO1 Browser Client URL"
                      placeholder="https://bo1.cozycommons.dev/ or http://127.0.0.1:8088/"
                      value={customClientUrl}
                      onChange={(e) => updateCustomClientUrl(e.target.value)}
                    />
                  </label>
                )}
                <div className="halo-lobby-actions">
                  {room.relay?.url && (
                    <button
                      type="button"
                      className="halo-btn halo-btn-primary"
                      onClick={launchInBrowser}
                      disabled={busy || !activeClientUrl}
                    >
                      Launch BO1 {room.settings.mode_label} →
                    </button>
                  )}
                  {room.is_host && (
                    <button type="button" className="halo-btn" onClick={startMatch} disabled={busy}>
                      {room.status === 'in_progress' ? 'Bump Match' : 'Mark In Match'}
                    </button>
                  )}
                  {!room.is_host && room.status === 'waiting' && (
                    <button type="button" className="halo-btn" onClick={toggleReady} disabled={busy}>
                      {me?.ready ? 'Unready' : 'Ready Up'}
                    </button>
                  )}
                  {room.relay?.url && (
                    <button
                      type="button"
                      className="halo-btn"
                      onClick={() => copyText(room.relay.url, 'System Link WebSocket URL copied.')}
                    >
                      Copy Relay URL
                    </button>
                  )}
                  {room.fridge?.token && (
                    <>
                      <button type="button" className="halo-btn" onClick={warmFridge} disabled={busy}>
                        Pre-Warm Fridge Map
                      </button>
                      <button type="button" className="halo-btn" onClick={copyNativeSyncCommand} disabled={busy}>
                        Copy Native Sync
                      </button>
                    </>
                  )}
                  <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                    {room.is_host ? 'Close Room' : 'Leave Room'}
                  </button>
                </div>
              </section>

              <section className="halo-card">
                <h2>Active Players ({room.member_count}/{room.max_players} · {room.peer_count} live)</h2>
                <ul className="halo-roster">
                  {room.members.map((m) => (
                    <li key={m.user_id}>
                      <div>
                        <span className="halo-roster-name">{m.name}</span>
                        {m.ip && <p><code>{m.ip}</code></p>}
                      </div>
                      <div className="halo-lobby-actions">
                        {m.is_host && <span className="halo-tag host">Host</span>}
                        <span className={`halo-tag ${m.connected ? 'ready' : ''}`}>
                          {m.connected ? 'On Relay' : 'Lobby'}
                        </span>
                        {!m.is_host && (
                          <span className={`halo-tag ${m.ready ? 'ready' : ''}`}>
                            {m.ready ? 'Ready' : 'Waiting'}
                          </span>
                        )}
                        {room.is_host && !m.is_host && (
                          <>
                            <button type="button" className="halo-btn" onClick={() => kick(m.user_id, false)} disabled={busy}>Kick</button>
                            <button type="button" className="halo-btn halo-btn-danger" onClick={() => kick(m.user_id, true)} disabled={busy}>Ban</button>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
