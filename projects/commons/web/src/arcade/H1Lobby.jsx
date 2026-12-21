import React, { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import './halo-lobby.css';

const DEFAULT_MAPS = [
  { id: 'mp_shipment', label: 'Shipment' },
  { id: 'mp_crash', label: 'Crash' },
  { id: 'mp_backlot', label: 'Backlot' },
  { id: 'mp_vacant', label: 'Vacant' },
  { id: 'mp_crossfire', label: 'Crossfire' },
  { id: 'mp_strike', label: 'Strike' },
  { id: 'mp_overgrown', label: 'Overgrown' },
  { id: 'mp_bog', label: 'Bog' },
  { id: 'mp_cargoship', label: 'Wet Work' },
  { id: 'mp_broadcast', label: 'Broadcast' },
  { id: 'mp_convoy', label: 'Ambush' },
  { id: 'mp_citystreets', label: 'District' },
];

const DEFAULT_GAMETYPES = [
  { id: 'war', label: 'Team Deathmatch' },
  { id: 'dm', label: 'Free-for-All' },
  { id: 'dom', label: 'Domination' },
  { id: 'sd', label: 'Search and Destroy' },
  { id: 'hq', label: 'Headquarters' },
  { id: 'koth', label: 'Hardpoint' },
  { id: 'kc', label: 'Kill Confirmed' },
];

const DEFAULT_BOT_DIFFICULTIES = [
  { value: 0, label: 'Recruit' },
  { value: 1, label: 'Regular' },
  { value: 2, label: 'Hardened / Veteran' },
];

const DEFAULT_PRESETS = [
  {
    id: 'shipment_ffa_chaos',
    name: 'Shipment FFA Chaos',
    description: 'Non-stop close-quarters Free-for-All mayhem on Shipment with 11 Regular bots.',
    map: 'mp_shipment',
    gametype: 'dm',
    bots_count: 11,
    bot_difficulty: 1,
    max_clients: 12,
    score_limit: 30,
    time_limit: 10,
  },
  {
    id: 'crash_tdm_classic',
    name: 'Crash 6v6 TDM',
    description: 'Iconic 6v6 Team Deathmatch around the downed chopper on Crash.',
    map: 'mp_crash',
    gametype: 'war',
    bots_count: 10,
    bot_difficulty: 1,
    max_clients: 12,
    score_limit: 75,
    time_limit: 10,
  },
  {
    id: 'backlot_domination',
    name: 'Backlot Domination',
    description: 'Three-flag tactical Domination across Backlot on Hardened/Veteran bots.',
    map: 'mp_backlot',
    gametype: 'dom',
    bots_count: 10,
    bot_difficulty: 2,
    max_clients: 12,
    score_limit: 200,
    time_limit: 15,
  },
  {
    id: 'vacant_hardpoint',
    name: 'Vacant Hardpoint',
    description: 'Tight hallway and warehouse Hardpoint rotations inside Vacant.',
    map: 'mp_vacant',
    gametype: 'koth',
    bots_count: 10,
    bot_difficulty: 1,
    max_clients: 12,
    score_limit: 250,
    time_limit: 10,
  },
  {
    id: 'crossfire_snipers_tdm',
    name: 'Crossfire Snipers',
    description: 'Long-lane sniper duels down Crossfire street against Hardened/Veteran bots.',
    map: 'mp_crossfire',
    gametype: 'war',
    bots_count: 10,
    bot_difficulty: 2,
    max_clients: 12,
    score_limit: 75,
    time_limit: 10,
  },
  {
    id: 'strike_search_destroy',
    name: 'Strike S&D',
    description: 'Competitive 6v6 Search & Destroy on Strike with Hardened/Veteran bots.',
    map: 'mp_strike',
    gametype: 'sd',
    bots_count: 10,
    bot_difficulty: 2,
    max_clients: 12,
    score_limit: 4,
    time_limit: 3,
  },
];

const DEFAULT_OFFICIAL_LINKS = {
  h1_mod_releases: 'https://github.com/cozycommons/h1-mod/releases',
  steam_mwr_sp: 'https://store.steampowered.com/app/393080/',
  steam_mwr_mp: 'https://store.steampowered.com/app/393100/',
};

export function buildH1ClientCommand(launch) {
  if (!launch) return '';
  if (typeof launch.client_cmd === 'string' && launch.client_cmd.trim()) {
    return launch.client_cmd;
  }
  const port = launch.udp_port || 27016;
  const password = launch.room_password || '';
  return `h1-mod.exe -multiplayer +set cg_auto_update 0${password ? ` +set password ${password}` : ''} +connect 127.0.0.1:${port}`;
}

export function buildH1ServerCommand(launch) {
  if (!launch || launch.role !== 'host') return '';
  if (typeof launch.server_cmd === 'string' && launch.server_cmd.trim()) {
    return launch.server_cmd;
  }
  const port = launch.udp_port || 27016;
  const password = launch.room_password || '';
  const cfg = launch.cfg_name || 'cozy_h1.cfg';
  return (
    `h1-mod.exe -dedicated +set cg_auto_update 0 +set onlinegame 1 +set net_port ${port} ` +
    `+set sv_lanOnly 1 +set g_password ${password} +exec ${cfg} +map_rotate`
  );
}

const FPS_CONTROLS_STORAGE_KEY = 'cozy_arcade_fps_controls_v1';

const DEFAULT_FPS_CONTROLS = {
  apply: false,
  dpi: 800,
  sensitivity: 3.0,
  fov: 90,
  fps_cap: 144,
  raw_mouse: true,
  invert_y: false,
  ads_mode: 'unchanged',
};

const FPS_CONTROL_PRESETS = [
  {
    id: 'balanced_crisp',
    label: 'Balanced Crisp (90 FOV · 3.0 sens)',
    values: { apply: true, sensitivity: 3.0, fov: 90, fps_cap: 144, raw_mouse: true, invert_y: false, ads_mode: 'hold' },
  },
  {
    id: 'low_sens_tac',
    label: 'Low-Sens Tac (95 FOV · 1.8 sens)',
    values: { apply: true, sensitivity: 1.8, fov: 95, fps_cap: 240, raw_mouse: true, invert_y: false, ads_mode: 'hold' },
  },
  {
    id: 'classic_cod4',
    label: 'Classic CoD4 (80 FOV · 4.5 sens)',
    values: { apply: true, sensitivity: 4.5, fov: 80, fps_cap: 125, raw_mouse: true, invert_y: false, ads_mode: 'hold' },
  },
  {
    id: 'ingame',
    label: 'Use In-Game Settings',
    values: { apply: false },
  },
];

export function computeCmPer360(dpi, sensitivity, mYaw = 0.022) {
  const d = Number(dpi);
  const s = Number(sensitivity);
  if (!Number.isFinite(d) || !Number.isFinite(s) || d <= 0 || s <= 0) return null;
  return Number(((2.54 * 360) / (d * s * mYaw)).toFixed(1));
}

function loadSavedFpsControls() {
  try {
    const raw = window.localStorage.getItem(FPS_CONTROLS_STORAGE_KEY);
    if (!raw) return DEFAULT_FPS_CONTROLS;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_FPS_CONTROLS;
    return { ...DEFAULT_FPS_CONTROLS, ...parsed };
  } catch {
    return DEFAULT_FPS_CONTROLS;
  }
}

export function buildCozyLauncherUri({ game = 'h1', room, ticket, apiBase }) {
  if (!room || !ticket) return '';
  const params = new URLSearchParams({ game, room, ticket });
  if (apiBase) params.set('api', apiBase.replace(/\/+$/, ''));
  return `cozy-arcade://launch?${params.toString()}`;
}

export default function H1Lobby({ onLaunchUri } = {}) {
  const { code } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { supabase } = useSupabase();

  const [session, setSession] = useState(undefined);
  const [meta, setMeta] = useState(null);
  const [presets, setPresets] = useState(DEFAULT_PRESETS);
  const [activePreset, setActivePreset] = useState('');
  const [room, setRoom] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');

  const [mapName, setMapName] = useState('mp_crash');
  const [gametype, setGametype] = useState('war');
  const [botsCount, setBotsCount] = useState(10);
  const [botDifficulty, setBotDifficulty] = useState(1);
  const [maxClients, setMaxClients] = useState(12);
  const [fpsControls, setFpsControls] = useState(loadSavedFpsControls);

  const updateFpsControls = useCallback((patch) => {
    setFpsControls((prev) => {
      const next = { ...prev, ...patch };
      try {
        window.localStorage.setItem(FPS_CONTROLS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota / private mode failures
      }
      return next;
    });
  }, []);

  const apiBase = getUrl().replace(/\/$/, '');
  const token = session?.access_token || '';
  const currentUserId = session?.user?.id || '';
  const signInHref = '/account?next=' + encodeURIComponent(location.pathname + location.search);

  useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (active) setSession(data?.session ?? null);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_ev, next) => {
      if (active) setSession(next ?? null);
    });
    return () => {
      active = false;
      sub?.subscription?.unsubscribe?.();
    };
  }, [supabase]);

  const apiFetch = useCallback(
    async (path, options = {}) => {
      const headers = { Authorization: `Bearer ${token}` };
      if (options.body) headers['Content-Type'] = 'application/json';
      if (options.headers) Object.assign(headers, options.headers);
      const resp = await fetch(`${apiBase}${path}`, {
        ...options,
        headers,
      });
      const payload = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(payload?.detail || payload?.error?.message || `Request failed (${resp.status})`);
      }
      return payload;
    },
    [apiBase, token],
  );

  useEffect(() => {
    if (!token) return;
    let active = true;
    apiFetch('/arcade/h1/meta')
      .then((data) => {
        if (!active) return;
        setMeta(data);
        if (Array.isArray(data?.presets) && data.presets.length > 0) {
          setPresets(data.presets);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    apiFetch('/arcade/h1/presets')
      .then((data) => {
        if (active && Array.isArray(data?.presets) && data.presets.length > 0) {
          setPresets(data.presets);
        }
      })
      .catch(() => {
        // Fallback to meta presets or defaults silently.
      });
    return () => {
      active = false;
    };
  }, [token, apiFetch]);

  useEffect(() => {
    if (!token || !code) {
      setRoom(null);
      return;
    }
    let active = true;
    const load = () =>
      apiFetch(`/arcade/h1/rooms/${encodeURIComponent(code)}`)
        .then((data) => {
          if (!active) return;
          setRoom(data);
          setError('');
        })
        .catch((err) => {
          if (active) setError(err.message);
        });
    load();
    const timer = setInterval(load, 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [token, code, apiFetch]);

  const applyPresetToForm = (preset) => {
    setActivePreset(preset.id);
    setMapName(preset.map);
    setGametype(preset.gametype);
    setBotsCount(preset.bots_count);
    setBotDifficulty(preset.bot_difficulty);
    if (preset.max_clients) setMaxClients(preset.max_clients);
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const created = await apiFetch('/arcade/h1/rooms', {
        method: 'POST',
        body: JSON.stringify({
          ...(activePreset ? { preset: activePreset } : {}),
          map: mapName,
          gametype,
          bots_count: Number(botsCount),
          bot_difficulty: Number(botDifficulty),
          max_clients: Number(maxClients),
        }),
      });
      setRoom(created);
      navigate(`/arcade/h1/${created.code}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handlePatch = async (patch) => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const updated = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setRoom(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleReady = async (nextReady) => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const updated = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/ready`, {
        method: 'POST',
        body: JSON.stringify({ ready: nextReady }),
      });
      setRoom(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleKick = async (targetUserId) => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const updated = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/kick`, {
        method: 'POST',
        body: JSON.stringify({ user_id: targetUserId }),
      });
      setRoom(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleTransferHost = async (targetUserId) => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const updated = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/transfer-host`, {
        method: 'POST',
        body: JSON.stringify({ user_id: targetUserId }),
      });
      setRoom(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async () => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const started = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/start`, {
        method: 'POST',
      });
      setRoom(started);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const reset = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/reset`, {
        method: 'POST',
      });
      setRoom(reset);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async () => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/leave`, {
        method: 'POST',
      });
      setRoom(null);
      navigate('/arcade/h1');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleThinLaunch = async () => {
    if (!room) return;
    setBusy(true);
    setError('');
    try {
      const controlsPayload = {
        apply: Boolean(fpsControls.apply),
        sensitivity: Number(fpsControls.sensitivity) || 3.0,
        fov: Number(fpsControls.fov) || 90,
        fps_cap: Number(fpsControls.fps_cap) || 0,
        raw_mouse: Boolean(fpsControls.raw_mouse),
        invert_y: Boolean(fpsControls.invert_y),
        ads_mode: fpsControls.ads_mode || 'unchanged',
      };
      const issued = await apiFetch(`/arcade/h1/rooms/${encodeURIComponent(room.code)}/launch-ticket`, {
        method: 'POST',
        body: JSON.stringify({ controls: controlsPayload }),
      });
      const uri = buildCozyLauncherUri({
        game: 'h1',
        room: issued.room || room.code,
        ticket: issued.ticket,
        apiBase,
      });
      if (!uri) throw new Error('Could not build Cozy launcher URI.');
      if (typeof onLaunchUri === 'function') {
        onLaunchUri(uri);
      } else {
        window.location.assign(uri);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (label, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 2000);
    } catch {
      setCopied('');
    }
  };

  const maps = meta?.maps || DEFAULT_MAPS;
  const gametypes = meta?.gametypes || DEFAULT_GAMETYPES;
  const difficulties = meta?.bot_difficulties || DEFAULT_BOT_DIFFICULTIES;
  const officialLinks = meta?.official_links || DEFAULT_OFFICIAL_LINKS;
  const fridge = room?.fridge || meta?.fridge;
  const savesFound = Boolean(fridge?.saves_found);
  const myMember = room?.members?.find((m) => m.id === currentUserId) || null;
  const clientCmd = buildH1ClientCommand(room?.launch);
  const serverCmd = buildH1ServerCommand(room?.launch);

  if (session === undefined) {
    return <main className="halo-lobby-page"><p>Checking Commons session…</p></main>;
  }

  if (session === null) {
    return (
      <main className="halo-lobby-page">
        <div className="halo-lobby-wrap">
          <div className="halo-card">
            <h1>Cozy Modern Warfare Remastered (H1) Waiting Room</h1>
            <p>
              Sign in with your Commons account to create or join a private MWR room powered by open-source{' '}
              <code>auroramod/h1-mod</code> and <code>cozy-tunnel</code> (UDP 27016). Zero game files are hosted
              here — install MWR through your own Steam account.
            </p>
            <Link className="halo-btn halo-btn-primary" to={signInHref}>Sign in to continue</Link>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="halo-lobby-page">
      <div className="halo-lobby-wrap">
        <header className="halo-hero">
          <Link to="/arcade">← Back to Cozy Arcade</Link>
          <h1>Cozy Modern Warfare Remastered (H1)</h1>
          <p>
            Private friends &amp; bots lobbies via open-source <code>auroramod/h1-mod</code> +{' '}
            <code>cozy-tunnel</code> (UDP 27016, zero port forwarding, no public server browser).
          </p>
          <div className="halo-pill-row">
            <span className="halo-pill" data-testid="h1-tunnel-badge">
              <span className="halo-dot ok" />
              cozy-tunnel · UDP 27016 · LAN-only (sv_lanOnly 1)
            </span>
            <span className="halo-pill" data-testid="h1-fridge-saves-badge">
              <span className={`halo-dot ${savesFound ? 'ice' : ''}`} />
              Your Fridge (h1-saves): {savesFound ? 'Found' : 'Not Synced'} · Configs/Saves Only (Steam owns 60 GB base game)
            </span>
          </div>
        </header>

        {error && <p className="halo-error" role="alert">{error}</p>}

        {!room ? (
          <form className="halo-card" onSubmit={handleCreate}>
            <h2>Create a Private MWR Room</h2>

            <div>
              <h3>Match Presets</h3>
              <div role="group" aria-label="Match presets" className="halo-pill-row">
                {presets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`halo-btn ${activePreset === p.id ? 'halo-btn-gold' : ''}`}
                    title={p.description}
                    aria-pressed={activePreset === p.id}
                    onClick={() => applyPresetToForm(p)}
                  >
                    {p.name}
                  </button>
                ))}
              </div>
            </div>

            <div className="halo-fields">
              <label>
                Map
                <select className="halo-select" value={mapName} onChange={(e) => setMapName(e.target.value)}>
                  {maps.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
              </label>
              <label>
                Mode
                <select className="halo-select" value={gametype} onChange={(e) => setGametype(e.target.value)}>
                  {gametypes.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
                </select>
              </label>
              <label>
                Bots ({botsCount})
                <input
                  type="range"
                  min="0"
                  max="17"
                  value={botsCount}
                  onChange={(e) => setBotsCount(Number(e.target.value))}
                />
              </label>
              <label>
                Bot Difficulty
                <select
                  className="halo-select"
                  value={botDifficulty}
                  onChange={(e) => setBotDifficulty(Number(e.target.value))}
                >
                  {difficulties.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                </select>
              </label>
              <label>
                Max Clients
                <input
                  className="halo-select"
                  type="number"
                  min="2"
                  max="18"
                  value={maxClients}
                  onChange={(e) => setMaxClients(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="halo-card" data-testid="h1-byo-notice">
              <h3>Local BYO Steam + h1-mod Setup</h3>
              <p>
                Each player installs <em>Call of Duty: Modern Warfare Remastered</em> through their own Steam PC
                library and places the official open-source <code>h1-mod.exe</code> release beside it. Keep the ~60 GB
                Steam game in Steam — use Cozy Fridge (<code>h1-saves</code>, owner-only) strictly for small{' '}
                <code>players2/</code> personal configs and loadouts.
              </p>
              <div className="halo-lobby-actions">
                <a className="halo-btn" href={officialLinks.h1_mod_releases} target="_blank" rel="noopener noreferrer">
                  Cozy H1-Mod Releases (Pinned GPL-3.0)
                </a>
                <a className="halo-btn" href={officialLinks.steam_mwr_mp} target="_blank" rel="noopener noreferrer">
                  Steam MWR (AppID 393100)
                </a>
              </div>
            </div>

            <div className="halo-lobby-actions">
              <button type="submit" className="halo-btn halo-btn-primary" disabled={busy}>
                {busy ? 'Creating…' : 'Create Private Room'}
              </button>
            </div>
          </form>
        ) : (
          <section className={`halo-card ${room.status === 'in_progress' ? 'halo-card-live' : ''}`}>
            <div className="halo-lobby-bar-inner">
              <h2>Room {room.code}</h2>
              <div className="halo-lobby-actions">
                <button
                  type="button"
                  className="halo-btn"
                  onClick={() => handleCopy('invite', `${window.location.origin}/arcade/h1/${room.code}`)}
                >
                  {copied === 'invite' ? 'Copied invite link' : 'Copy invite link'}
                </button>
                <button type="button" className="halo-btn halo-btn-danger" onClick={handleLeave} disabled={busy}>
                  Leave Room
                </button>
              </div>
            </div>

            <p>
              <strong>h1-mod (UDP 27016)</strong> · {room.settings.map_label} · {room.settings.gametype_label} ·{' '}
              {room.settings.bots_count} bots ({room.settings.bot_difficulty_label}) · Max {room.settings.max_clients}
            </p>

            {room.is_host && room.status === 'waiting' && (
              <div className="halo-host-controls">
                <div role="group" aria-label="Quick presets" className="halo-pill-row">
                  {presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="halo-btn"
                      disabled={busy}
                      onClick={() => handlePatch({ preset: p.id })}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>

                <div className="halo-fields">
                  <label>
                    Map
                    <select
                      className="halo-select"
                      value={room.settings.map}
                      onChange={(e) => handlePatch({ map: e.target.value })}
                      disabled={busy}
                    >
                      {maps.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                    </select>
                  </label>
                  <label>
                    Mode
                    <select
                      className="halo-select"
                      value={room.settings.gametype}
                      onChange={(e) => handlePatch({ gametype: e.target.value })}
                      disabled={busy}
                    >
                      {gametypes.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
                    </select>
                  </label>
                  <label>
                    Bots
                    <input
                      className="halo-select"
                      type="number"
                      min="0"
                      max="17"
                      value={room.settings.bots_count}
                      onChange={(e) => handlePatch({ bots_count: Number(e.target.value) })}
                      disabled={busy}
                    />
                  </label>
                  <label>
                    Bot Difficulty
                    <select
                      className="halo-select"
                      value={room.settings.bot_difficulty}
                      onChange={(e) => handlePatch({ bot_difficulty: Number(e.target.value) })}
                      disabled={busy}
                    >
                      {difficulties.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                    </select>
                  </label>
                </div>
              </div>
            )}

            <h3>Roster ({room.member_count})</h3>
            <ul className="halo-roster">
              {room.members.map((m) => (
                <li key={m.id}>
                  <span className="halo-roster-name">
                    <span>{m.name}</span>
                    {m.is_host && <span className="halo-tag host">Host</span>}
                  </span>
                  <div className="halo-lobby-actions">
                    <span className={`halo-tag ${m.ready ? 'ready' : ''}`}>{m.ready ? 'Ready' : 'Waiting'}</span>
                    {room.is_host && !m.is_host && (
                      <>
                        <button
                          type="button"
                          className="halo-btn"
                          disabled={busy}
                          onClick={() => handleTransferHost(m.id)}
                        >
                          Make Host
                        </button>
                        <button
                          type="button"
                          className="halo-btn halo-btn-danger"
                          disabled={busy}
                          onClick={() => handleKick(m.id)}
                        >
                          Kick
                        </button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>

            <div className="halo-lobby-actions">
              {!room.is_host && (
                <button
                  type="button"
                  className={`halo-btn ${myMember?.ready ? '' : 'halo-btn-primary'}`}
                  onClick={() => handleReady(!myMember?.ready)}
                  disabled={busy}
                >
                  {myMember?.ready ? 'Unready' : 'Ready Up'}
                </button>
              )}
              {room.is_host && room.status === 'waiting' && (
                <button type="button" className="halo-btn halo-btn-primary" onClick={handleStart} disabled={busy}>
                  {busy ? 'Starting…' : 'Start Match'}
                </button>
              )}
              {room.is_host && room.status === 'in_progress' && (
                <button type="button" className="halo-btn" onClick={handleReset} disabled={busy}>
                  Return to Waiting Room
                </button>
              )}
            </div>

            {room.launch && (
              <div className="halo-card" data-testid="h1-launch-bundle">
                <h3>Private Launch Bundle (h1-mod · {room.launch.role})</h3>
                <div className="halo-lobby-actions">
                  <button
                    type="button"
                    className="halo-btn halo-btn-primary"
                    onClick={handleThinLaunch}
                    disabled={busy}
                  >
                    {busy ? 'Opening…' : 'Launch in H1-Mod (1-Click)'}
                  </button>
                </div>
                <div className="halo-card" data-testid="h1-fps-controls">
                  <h4>FPS Controls &amp; Sensitivity (Shared Profile)</h4>
                  <div className="halo-preset-grid">
                    {FPS_CONTROL_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="halo-btn"
                        onClick={() => updateFpsControls(p.values)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <label className="halo-field">
                    <span>
                      <input
                        type="checkbox"
                        checked={Boolean(fpsControls.apply)}
                        onChange={(e) => updateFpsControls({ apply: e.target.checked })}
                      />{' '}
                      Apply Cozy FPS controls on 1-Click launch (otherwise keep in-game <code>players2/</code>)
                    </span>
                  </label>
                  {fpsControls.apply && (
                    <div className="halo-grid">
                      <label className="halo-field">
                        <span>Mouse DPI (cm/360° helper)</span>
                        <input
                          type="number"
                          min={100}
                          max={25600}
                          step={50}
                          aria-label="Mouse DPI"
                          value={fpsControls.dpi}
                          onChange={(e) => updateFpsControls({ dpi: Number(e.target.value) })}
                        />
                      </label>
                      <label className="halo-field">
                        <span>
                          Sensitivity{' '}
                          {computeCmPer360(fpsControls.dpi, fpsControls.sensitivity)
                            ? `(${computeCmPer360(fpsControls.dpi, fpsControls.sensitivity)} cm/360°)`
                            : ''}
                        </span>
                        <input
                          type="number"
                          min={0.1}
                          max={30}
                          step={0.1}
                          aria-label="Mouse Sensitivity"
                          value={fpsControls.sensitivity}
                          onChange={(e) => updateFpsControls({ sensitivity: Number(e.target.value) })}
                        />
                      </label>
                      <label className="halo-field">
                        <span>FOV (cg_fov)</span>
                        <input
                          type="number"
                          min={65}
                          max={120}
                          step={1}
                          aria-label="Field of View"
                          value={fpsControls.fov}
                          onChange={(e) => updateFpsControls({ fov: Number(e.target.value) })}
                        />
                      </label>
                      <label className="halo-field">
                        <span>FPS Cap (0 = uncapped)</span>
                        <input
                          type="number"
                          min={0}
                          max={300}
                          step={1}
                          aria-label="FPS Cap"
                          value={fpsControls.fps_cap}
                          onChange={(e) => updateFpsControls({ fps_cap: Number(e.target.value) })}
                        />
                      </label>
                      <label className="halo-field">
                        <span>ADS Mode (MOUSE2)</span>
                        <select
                          aria-label="ADS Mode"
                          value={fpsControls.ads_mode}
                          onChange={(e) => updateFpsControls({ ads_mode: e.target.value })}
                        >
                          <option value="unchanged">Keep In-Game Bind</option>
                          <option value="hold">Hold ADS (+speed_throw)</option>
                          <option value="toggle">Toggle ADS (toggleads_throw)</option>
                        </select>
                      </label>
                      <label className="halo-field">
                        <span>
                          <input
                            type="checkbox"
                            checked={Boolean(fpsControls.raw_mouse)}
                            onChange={(e) => updateFpsControls({ raw_mouse: e.target.checked })}
                          />{' '}
                          Raw Mouse (zero accel / smoothing)
                        </span>
                      </label>
                      <label className="halo-field">
                        <span>
                          <input
                            type="checkbox"
                            checked={Boolean(fpsControls.invert_y)}
                            onChange={(e) => updateFpsControls({ invert_y: e.target.checked })}
                          />{' '}
                          Invert Y-Axis
                        </span>
                      </label>
                    </div>
                  )}
                </div>
                <p>
                  Uses the single cross-platform Cozy Arcade thin launcher (1-time setup:{' '}
                  <code>python sdk/cozy_launcher.py register</code>) — verifies pinned{' '}
                  <code>cozycommons/h1-mod</code> SHA-256 and launches directly into the match.
                </p>
                <p>
                  Or run manually with <code>cozy-tunnel</code> (UDP {room.launch.udp_port} only, zero port forwarding,
                  private <code>sv_lanOnly 1</code>):
                </p>
                <pre>{room.launch.tunnel_cmd || room.launch.tunnel_argv.join(' ')}</pre>
                <div className="halo-lobby-actions">
                  <button
                    type="button"
                    className="halo-btn"
                    onClick={() => handleCopy('tunnel', room.launch.tunnel_cmd || room.launch.tunnel_argv.join(' '))}
                  >
                    {copied === 'tunnel' ? 'Copied tunnel command' : 'Copy tunnel command'}
                  </button>
                </div>

                {room.launch.role === 'host' && room.launch.server_cfg && (
                  <>
                    <p>
                      1. Save <code>{room.launch.cfg_path || `h1-mod/${room.launch.cfg_name || 'cozy_h1.cfg'}`}</code>{' '}
                      inside your local Steam MWR folder (<code>h1-mod/</code> is the <code>+exec</code> search path):
                    </p>
                    <pre>{room.launch.server_cfg}</pre>
                    <div className="halo-lobby-actions">
                      <button
                        type="button"
                        className="halo-btn"
                        onClick={() => handleCopy('cfg', room.launch.server_cfg)}
                      >
                        {copied === 'cfg' ? 'Copied cozy_h1.cfg' : 'Copy cozy_h1.cfg'}
                      </button>
                    </div>
                    <p>2. Launch your private local dedicated server:</p>
                    <pre>{serverCmd}</pre>
                    <div className="halo-lobby-actions">
                      <button
                        type="button"
                        className="halo-btn halo-btn-primary"
                        onClick={() => handleCopy('server', serverCmd)}
                      >
                        {copied === 'server' ? 'Copied host command' : 'Copy host command'}
                      </button>
                    </div>
                    {room.launch.bot_spawn_cmd && (
                      <>
                        <p>Optional: spawn built-in MWR bots from the dedicated server console once the map loads:</p>
                        <pre>{room.launch.bot_spawn_cmd}</pre>
                      </>
                    )}
                  </>
                )}

                <p>
                  {room.launch.role === 'host' ? '3. Connect your local client:' : 'Join over your local cozy-tunnel:'}
                </p>
                <pre>{clientCmd}</pre>
                <div className="halo-lobby-actions">
                  <button
                    type="button"
                    className="halo-btn halo-btn-primary"
                    onClick={() => handleCopy('client', clientCmd)}
                  >
                    {copied === 'client' ? 'Copied join command' : 'Copy join command'}
                  </button>
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
