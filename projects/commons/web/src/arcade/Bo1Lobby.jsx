import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeSession } from './useArcadeSession.js';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import { getUrl } from '../api';
import './halo-lobby.css';
import './cod-lobby.css';

const CLIENT_URL_STORAGE_KEY = 'arcade.bo1.client_url';
const WARM_WAIT_MS = 1500;
const MAP_SETTLE_MS = 1000;

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Mouse'],
  ['Fire', 'Left click'],
  ['Aim', 'Right click'],
  ['Jump / Select', 'Space'],
  ['Crouch / Back', 'C'],
  ['Reload / Use', 'R'],
  ['Switch weapon', '1'],
  ['Grenade', 'G'],
  ['Tactical', 'Q'],
  ['Knife', 'F'],
  ['Sprint', 'Shift'],
  ['Menus', 'Arrow keys'],
  ['Start / Pause', 'Enter or Esc'],
];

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
  max_bots: 17,
  bot_difficulties: [
    { id: 'easy', label: 'Recruit' },
    { id: 'normal', label: 'Regular' },
    { id: 'hard', label: 'Hardened' },
    { id: 'fu', label: 'Veteran' },
  ],
  client_url: '/arcade/bo1/web/',
  client_urls: { zm: '/arcade/bo1/web/', mp: '/arcade/bo1/web/' },
};

const ROOM_LOST = new Set([403, 404, 409]);

const DEFAULT_DRAFT = {
  mode: 'zm',
  map: 'zombie_theater',
  gametype: 'zclassic',
  max_players: 4,
};

const DEFAULT_MP_BOTS = 9;
const DEFAULT_BOT_DIFFICULTY = 'normal';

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
  const snapped = { mode: info.id, map, gametype, max_players };
  if (info.id !== 'mp') return snapped;
  const rawBots = modeChanged && patch.bots === undefined ? DEFAULT_MP_BOTS : Number(next.bots || 0);
  return {
    ...snapped,
    bots: Math.max(0, Math.min(meta.max_bots ?? DEFAULT_META.max_bots, rawBots)),
    bot_difficulty: next.bot_difficulty || DEFAULT_BOT_DIFFICULTY,
  };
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

export function buildBo1LaunchUrl(baseUrl, { roomCode, wsUrl, mode, settings = null, isHost = false, classes = false, players = 1, name = '', fridge = null, profileToken = '', apiOrigin = '' }) {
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
  if (settings) {
    target.searchParams.set('match', classes ? 'classes' : isHost ? 'host' : 'join');
    target.searchParams.set('map', settings.map);
    target.searchParams.set('players', String(players));
  }
  if (mode === 'mp' && settings) {
    target.searchParams.set('gametype', settings.gametype);
    target.searchParams.set('bots', String(settings.bots || 0));
    target.searchParams.set('bot_difficulty', settings.bot_difficulty || DEFAULT_BOT_DIFFICULTY);
  }
  if (fridge?.token && fridge?.game_url) {
    const hash = new URLSearchParams();
    hash.set('fridge_token', fridge.token);
    hash.set('web_game_url', fridge.game_url);
    if (name) hash.set('name', name);
    if (profileToken && target.origin === new URL(apiOrigin || window.location.origin).origin) hash.set('profile_token', profileToken);
    if (fridge.update_url) hash.set('web_update_url', fridge.update_url);
    target.hash = hash.toString();
  }
  return target.toString();
}

function GameFiles({ fridgeStatus }) {
  const labels = Array.isArray(fridgeStatus?.libraries)
    ? fridgeStatus.libraries.map((lib) => String(lib?.label || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const missing = [
    !labels.some((l) => ['bo1-game', 'bo1-360', 'bo1'].includes(l)) && 'the game',
    !labels.some((l) => ['bo1-tu11', 'bo1-360'].includes(l)) && 'title update 11',
  ].filter(Boolean);

  return (
    <section className="halo-card" aria-label="Your game files">
      <h2>Your game files</h2>
      {fridgeStatus === null ? (
        <p>Checking your Cozy Fridge…</p>
      ) : fridgeStatus.ready ? (
        <p>
          <span className="halo-dot ok" style={{ display: 'inline-block', marginRight: '8px' }} aria-hidden="true" />
          Black Ops is ready in your Cozy Fridge.
          {missing.length > 0 && ` Could not find ${missing.join(' or ')}.`}
        </p>
      ) : (
        <p>
          Black Ops is not in your Cozy Fridge yet. You can still play: open the game and drop in your own Xbox 360 disc
          image and title update 11.
        </p>
      )}
      <p>Cozy Commons does not host any Call of Duty files. The game runs from your own copy.</p>
    </section>
  );
}

const HOW_TO_PLAY = {
  mp: [
    <>The host picks a map, a mode and bots, then everyone presses <strong>Play Multiplayer</strong>.</>,
    <>The match starts by itself. The first one may pause while the map downloads.</>,
    <>Click the game, then choose a class with the arrow keys and <strong>Space</strong>.</>,
    <>Kills earn XP. New ranks unlock weapons, perks and killstreaks.</>,
    <>The next match starts 30 seconds after one ends. To change your setup, open <strong>Classes and killstreaks</strong>. Your rank is saved to your account.</>,
  ],
  zm: [
    <>Press <strong>Play Zombies</strong>. Alone in the room, the game starts your map by itself.</>,
    <>With friends, press <strong>Enter</strong> on the title screen, then use the arrow keys and <strong>Space</strong> to choose <strong>Zombies</strong>, then <strong>System Link</strong>.</>,
    <>The first round may pause while the map downloads.</>,
    <>Click the game to aim. Kills and repairs earn points for doors, guns and perks.</>,
    <>Hold <strong>R</strong> at a window to rebuild it.</>,
  ],
};

function HowToPlay({ mode }) {
  return (
    <section className="halo-card" aria-label="How to play">
      <h2>How to play</h2>
      <ol className="cod-steps">
        {(HOW_TO_PLAY[mode] || HOW_TO_PLAY.zm).map((step, i) => <li key={i}>{step}</li>)}
      </ol>
      <dl className="cod-keys">
        {KEYS.map(([action, key]) => <div key={action}><dt>{action}</dt><dd><kbd>{key}</kbd></dd></div>)}
      </dl>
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
      {settings.mode === 'mp' && (
        <label>Bots
          <select
            className="halo-select"
            value={settings.bots || 0}
            disabled={disabled}
            onChange={(e) => change({ bots: Number(e.target.value) })}
          >
            <option value={0}>No bots</option>
            {Array.from({ length: meta.max_bots ?? DEFAULT_META.max_bots }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>{n} {n === 1 ? 'bot' : 'bots'}</option>
            ))}
          </select>
        </label>
      )}
      {settings.mode === 'mp' && (settings.bots || 0) > 0 && (
        <label>Bot difficulty
          <select
            className="halo-select"
            value={settings.bot_difficulty || DEFAULT_BOT_DIFFICULTY}
            disabled={disabled}
            onChange={(e) => change({ bot_difficulty: e.target.value })}
          >
            {(meta.bot_difficulties || DEFAULT_META.bot_difficulties).map((d) => (
              <option key={d.id} value={d.id}>{d.label}</option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

export default function Bo1Lobby({
  navigateTo = (url) => window.location.assign(url),
  clientUrl = '',
}) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');

  const session = useArcadeSession(supabase);
  const coverOf = useArcadeCovers();
  const lastSettings = useRef(null);
  const [meta, setMeta] = useState(DEFAULT_META);
  const [rooms, setRooms] = useState([]);
  const [fridgeStatus, setFridgeStatus] = useState(null);
  const [modeFilter, setModeFilter] = useState('all');
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [draft, setDraft] = useState(DEFAULT_DRAFT);
  const [joinCode, setJoinCode] = useState('');
  const [customClientUrl, setCustomClientUrl] = useState(loadSavedClientUrl);
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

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
    if (!resp.ok) {
      const failure = new Error(typeof payload.detail === 'string' ? payload.detail : 'Request failed.');
      failure.status = resp.status;
      throw failure;
    }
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

  const roomMode = room?.settings.mode;
  const roomMap = room?.settings.map;
  const queueMapFiles = useCallback(
    () => request('bo1/fridge/warm', 'POST', { mode: roomMode, map: roomMap }),
    [request, roomMode, roomMap],
  );
  const fridgeReady = Boolean(fridgeStatus?.ready);

  useEffect(() => {
    if (!fridgeReady || !roomMap) return undefined;
    const id = setTimeout(() => { queueMapFiles().catch(() => {}); }, MAP_SETTLE_MS);
    return () => clearTimeout(id);
  }, [fridgeReady, roomMap, queueMapFiles]);

  const loseRoom = useCallback((err) => {
    setRoom(null);
    setError('');
    setRoomProblem({ closed: err.status === 404, message: err.message });
  }, []);

  useEffect(() => {
    setRoom(null);
    setRoomProblem(null);
    if (!session || !code) return undefined;
    let cancelled = false;
    let id = null;
    const poll = async () => {
      try {
        const state = await request(`bo1/rooms/${encodeURIComponent(code)}`);
        if (cancelled) return;
        lastSettings.current = state.settings;
        setRoom(state);
        setError('');
      } catch (err) {
        if (cancelled) return;
        if (ROOM_LOST.has(err.status)) {
          clearInterval(id);
          loseRoom(err);
        } else {
          setError(err.message);
        }
      }
    };
    id = setInterval(poll, 2000);
    poll();
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request, loseRoom]);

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

  const createRoom = (settings) => run(async () => {
    const created = await request('bo1/rooms', 'POST', settings);
    navigate(`/arcade/bo1/${created.code}`);
  });

  const reopenRoom = () => createRoom(snapSettings(
    meta,
    DEFAULT_DRAFT,
    lastSettings.current || { mode: code.startsWith('mp') ? 'mp' : 'zm' },
  ));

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
    setToast('Room marked as in match.');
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

  async function launchInBrowser(classes = false) {
    if (!room?.relay?.url) return;
    setError('');
    setLaunching(true);
    let current;
    let profile;
    try {
      [current, profile] = await Promise.all([
        request(roomPath()),
        room.settings.mode === 'mp' ? request('web-profiles/bo1/token', 'POST').catch(() => null) : null,
      ]);
    } catch (err) {
      setLaunching(false);
      if (ROOM_LOST.has(err.status)) loseRoom(err);
      else setError(err.message);
      return;
    }
    const target = buildBo1LaunchUrl(resolvedClientUrl(current.settings.mode), {
      roomCode: current.code,
      wsUrl: current.relay?.url,
      mode: current.settings.mode,
      settings: current.settings,
      isHost: current.is_host,
      classes,
      players: current.members?.length || 1,
      name: current.members?.find((m) => m.user_id === session?.user?.id)?.name || '',
      fridge: current.fridge || null,
      profileToken: profile?.token || '',
      apiOrigin: api,
    });
    if (!target) {
      setLaunching(false);
      setError('Enter a valid game address (https:// or localhost) before launching.');
      return;
    }
    if (fridgeStatus?.ready) {
      await Promise.race([
        queueMapFiles().catch(() => null),
        new Promise((done) => { setTimeout(done, WARM_WAIT_MS); }),
      ]);
    }
    await request(roomPath('/launch'), 'POST').catch(() => {});
    navigateTo(target);
    setTimeout(() => setLaunching(false), 5000);
  }

  const warmFridge = () => run(async () => {
    const res = await queueMapFiles();
    setToast(`Getting ${room.settings.map_label} ready: ${res.queued_members} files queued.`);
  });

  function copyNativeSyncCommand() {
    if (!room?.fridge?.token || !room?.fridge?.game_url) return;
    const base = room.fridge.game_url.replace(/\/game\/$/, '');
    const cmd = `py -I tools/cozy_bo1.py sync --fridge-url ${base} --token ${room.fridge.token} --out bo1-data --mode ${room.settings.mode} --map ${room.settings.map}`;
    copyText(cmd, 'Windows download command copied.');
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
    <main className="halo-lobby-page cod-lobby-page bo1-lobby-page">
      <LobbyBar title="Black Ops">
        {code && <Link to="/arcade/bo1" className="halo-btn">All rooms</Link>}
      </LobbyBar>

      <div className="halo-lobby-wrap">
        <header className="cod-hero">
          <div>
            <p className="cod-hero-game">Call of Duty</p>
            <h1>Black Ops</h1>
            <p className="cod-hero-lede">
              Hold out in Kino der Toten or fight over Nuketown, right in your browser. Zombies takes up to 4 players and
              Multiplayer up to 18.
            </p>
          </div>
          <figure className="cod-hero-art"><ModeArt mode="bo1" thumb={coverOf('bo1')} /></figure>
        </header>

        {error && <div className="halo-error" role="alert">{error}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening the Black Ops lobby…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Call of Duty: Black Ops" />
        ) : !code ? (
          <div className="cod-lobby-stack">
            <div className="halo-grid">
              <section className="halo-card halo-card-live">
                <h2>Open a room</h2>
                <p>Pick a mode, then play alone or send friends the link.</p>
                <SettingsFields meta={meta} settings={draft} disabled={busy} onChange={(next) => setDraft(next)} />
                <div className="halo-lobby-actions">
                  <button type="button" className="halo-btn halo-btn-primary" onClick={() => createRoom(draft)} disabled={busy}>
                    {busy ? 'Opening…' : `Open ${modeInfo(meta, draft.mode).label} room`}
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
                  <button type="submit" className="halo-btn">Join by code</button>
                </form>
              </section>

              <section className="halo-card">
                <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                  <h2>Open rooms</h2>
                  <div className="halo-lobby-actions" role="group" aria-label="Filter rooms by mode">
                    {[['all', 'All'], ['zm', 'Zombies'], ['mp', 'Multiplayer']].map(([id, label]) => (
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
                  <p>No rooms are open yet.</p>
                ) : (
                  <ul className="halo-roster">
                    {filteredRooms.map((r) => (
                      <li key={r.code}>
                        <div>
                          <strong>
                            {r.settings.mode_label} · {r.settings.map_label} · {r.settings.gametype_label}
                          </strong>
                          <p>
                            <code>{r.code}</code> · {r.member_count}/{r.max_players} players ·{' '}
                            {r.status === 'in_progress' ? 'In match' : 'Waiting'}
                          </p>
                        </div>
                        <Link to={`/arcade/bo1/${r.code}`} className="halo-btn halo-btn-primary">Enter room</Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
            <GameFiles fridgeStatus={fridgeStatus} />
          </div>
        ) : roomProblem ? (
          <section className="halo-card">
            <h2>{roomProblem.closed ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.closed
                ? 'Rooms close when the host leaves or the server restarts. Open a new one to keep playing.'
                : roomProblem.message}
            </p>
            <div className="halo-lobby-actions">
              <button type="button" className="halo-btn halo-btn-primary" onClick={reopenRoom} disabled={busy}>
                {busy ? 'Opening…' : 'Open a new room'}
              </button>
              <Link to="/arcade/bo1" className="halo-btn">See open rooms</Link>
            </div>
          </section>
        ) : !room ? (
          <section className="halo-card">
            <p>Joining room <code>{code}</code>…</p>
            <Link to="/arcade/bo1" className="halo-btn">Back to rooms</Link>
          </section>
        ) : (
          <div className="cod-lobby-stack">
            <div className="halo-grid">
              <section className={`halo-card ${room.status === 'in_progress' ? 'halo-card-live' : ''}`}>
                <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                  <h2>
                    {room.settings.mode_label} {room.status === 'in_progress' ? 'in match' : 'room'} · <code>{room.code}</code>
                  </h2>
                  <div className="halo-lobby-actions">
                    <button
                      type="button"
                      className="halo-btn halo-btn-gold"
                      onClick={() => copyText(`${window.location.origin}/arcade/bo1/${room.code}`, 'Invite link copied.')}
                    >
                      Copy invite link
                    </button>
                  </div>
                </div>
                <SettingsFields
                  meta={meta}
                  settings={room.settings}
                  disabled={!room.is_host || busy}
                  onChange={updateSettings}
                />
                <p>
                  {room.settings.mode === 'mp'
                    ? 'The host’s game loads this map and starts the match. Everyone else joins it.'
                    : 'The map you pick here downloads first. You still choose the map inside the game.'}
                </p>
                {!clientUrl && !meta.client_urls?.[room.settings.mode] && !meta.client_url && !import.meta.env?.VITE_BO1_CLIENT_URL && (
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px' }}>
                    Game address
                    <input
                      className="halo-select"
                      type="url"
                      placeholder="https://… or http://localhost:8088/"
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
                      onClick={() => launchInBrowser()}
                      disabled={busy || launching || !activeClientUrl}
                    >
                      {launching ? 'Opening Black Ops…' : `Play ${room.settings.mode_label}`}
                    </button>
                  )}
                  {room.relay?.url && room.settings.mode === 'mp' && (
                    <button
                      type="button"
                      className="halo-btn"
                      onClick={() => launchInBrowser(true)}
                      disabled={busy || launching || !activeClientUrl}
                    >
                      Classes and killstreaks
                    </button>
                  )}
                  {room.is_host && (
                    <button type="button" className="halo-btn" onClick={startMatch} disabled={busy}>
                      {room.status === 'in_progress' ? 'Mark new match' : 'Mark in match'}
                    </button>
                  )}
                  {!room.is_host && room.status === 'waiting' && (
                    <button type="button" className="halo-btn" onClick={toggleReady} disabled={busy}>
                      {me?.ready ? 'Not ready' : 'Ready up'}
                    </button>
                  )}
                  <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                    {room.is_host ? 'Close room' : 'Leave room'}
                  </button>
                </div>
                <details>
                  <summary>Advanced</summary>
                  <div className="halo-lobby-actions">
                    {room.relay?.url && (
                      <button
                        type="button"
                        className="halo-btn"
                        onClick={() => copyText(room.relay.url, 'System Link address copied.')}
                      >
                        Copy System Link address
                      </button>
                    )}
                    {room.fridge?.token && (
                      <>
                        <button type="button" className="halo-btn" onClick={warmFridge} disabled={busy}>
                          Get map ready
                        </button>
                        <button type="button" className="halo-btn" onClick={copyNativeSyncCommand} disabled={busy}>
                          Copy Windows download command
                        </button>
                      </>
                    )}
                  </div>
                </details>
              </section>

              <section className="halo-card">
                <h2>Players {room.member_count}/{room.max_players}</h2>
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
                          {m.connected ? 'In game' : 'In lobby'}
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
            <HowToPlay mode={room.settings.mode} />
            <GameFiles fridgeStatus={fridgeStatus} />
          </div>
        )}
      </div>
    </main>
  );
}
