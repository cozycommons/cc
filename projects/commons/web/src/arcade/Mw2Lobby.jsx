import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { registerPageAgent } from '@/components/ui/agent';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { useArcadeLoad } from '../perf/useArcadeLoad.jsx';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import {
  ControlsPanel, KICKED, MAP_SETTLE_MS, OpenRooms, PartyPanel, Pick, Tiles, copyText, guestNote,
  hostRoom, loadMatch, saveMatch, useMatchRequest, useMatchRoom, useMouse, usePageTitle,
} from './codLobby.jsx';
import { useCouchGamepads } from './useCouchGamepads.js';
import { withMouse } from './mouse.js';
import './halo-lobby.css';
import './cod-lobby.css';

const MATCH_KEY = 'arcade.mw2.x360.match';
const DEFAULT_CLIENT_URL = '/arcade/mw2/web/';
const EXPECTED_FRIDGE_LABELS = ['mw2-web', 'mw2-game', 'mw2-tu6', 'mw2-360'];

export const MW2_MAPS = [
  { id: 'mp_rust', label: 'Rust' },
  { id: 'mp_terminal', label: 'Terminal' },
  { id: 'mp_highrise', label: 'Highrise' },
  { id: 'mp_boneyard', label: 'Scrapyard' },
  { id: 'mp_favela', label: 'Favela' },
  { id: 'mp_afghan', label: 'Afghan' },
  { id: 'mp_estate', label: 'Estate' },
  { id: 'mp_nightshift', label: 'Skidrow' },
  { id: 'mp_quarry', label: 'Quarry' },
  { id: 'mp_checkpoint', label: 'Karachi' },
  { id: 'mp_rundown', label: 'Rundown' },
  { id: 'mp_derail', label: 'Derail' },
  { id: 'mp_subbase', label: 'Sub Base' },
  { id: 'mp_underpass', label: 'Underpass' },
  { id: 'mp_brecourt', label: 'Wasteland' },
  { id: 'mp_invasion', label: 'Invasion' },
];

const DEFAULT_META = {
  maps: MW2_MAPS,
  gametypes: [
    { id: 'war', label: 'Team Deathmatch' },
    { id: 'dm', label: 'Free-for-All' },
    { id: 'dom', label: 'Domination' },
    { id: 'sd', label: 'Search & Destroy' },
  ],
  bot_difficulties: [
    { id: 'recruit', label: 'Recruit' },
    { id: 'regular', label: 'Regular' },
    { id: 'hardened', label: 'Hardened' },
    { id: 'veteran', label: 'Veteran' },
  ],
  max_bots: 10,
  max_players: 18,
  default_map: 'mp_rust',
  client_url: DEFAULT_CLIENT_URL,
};

const DEFAULT_SETTINGS = {
  map: 'mp_rust',
  gametype: 'war',
  bots: 6,
  bot_difficulty: 'regular',
};

const LOCAL_PLAYERS = [
  { id: 1, label: '1P (Just me)' },
  { id: 2, label: '2P split-screen' },
  { id: 3, label: '3P split-screen' },
  { id: 4, label: '4P split-screen' },
];

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Mouse'],
  ['Fire', 'Left click'],
  ['Aim down sights', 'Right click'],
  ['Jump', 'Space'],
  ['Sprint / Hold breath', 'Shift'],
  ['Crouch / Prone', 'C'],
  ['Reload / Use', 'R / F'],
  ['Melee', 'V / E'],
  ['Lethal / Tactical', 'G / Q'],
  ['Switch weapon', '1 / 2 / Wheel'],
  ['Scoreboard', 'Tab'],
  ['Toggle shell drawer', 'F9'],
];

function fitSettings(meta, saved) {
  const merged = { ...DEFAULT_SETTINGS, ...saved };
  const map = meta.maps.some((m) => m.id === merged.map) ? merged.map : (meta.default_map || meta.maps[0]?.id || 'mp_rust');
  const gametype = meta.gametypes.some((g) => g.id === merged.gametype) ? merged.gametype : meta.gametypes[0].id;
  const rawBots = typeof merged.bots === 'number' && Number.isFinite(merged.bots) ? Math.trunc(merged.bots) : DEFAULT_SETTINGS.bots;
  const bots = Math.max(0, Math.min(meta.max_bots, rawBots));
  const bot_difficulty = meta.bot_difficulties.some((d) => d.id === merged.bot_difficulty)
    ? merged.bot_difficulty
    : DEFAULT_SETTINGS.bot_difficulty;
  return { map, gametype, bots, bot_difficulty };
}

export function buildMw2LaunchUrl(baseUrl, {
  roomCode,
  wsUrl,
  settings = null,
  isHost = false,
  players = 1,
  localPlayers = 1,
  name = '',
  fridge = null,
  apiOrigin = '',
}) {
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
  if (wsUrl) {
    target.searchParams.set('ws', wsUrl);
    target.searchParams.set('net_cozy_relay_url', wsUrl);
  }
  target.searchParams.set('autostart', '1');
  if (settings) {
    target.searchParams.set('match', isHost ? 'host' : 'join');
    target.searchParams.set('map', settings.map);
    target.searchParams.set('gametype', settings.gametype || 'war');
    const rawBots = typeof settings.bots === 'number' && Number.isFinite(settings.bots) ? Math.max(0, Math.trunc(settings.bots)) : 0;
    target.searchParams.set('bots', String(rawBots));
    target.searchParams.set('bot_difficulty', settings.bot_difficulty || DEFAULT_SETTINGS.bot_difficulty);
    target.searchParams.set('players', String(Math.max(1, Math.trunc(Number(players)) || 1)));
    const local = Math.max(1, Math.min(4, Math.trunc(Number(localPlayers)) || 1));
    if (local > 1) {
      target.searchParams.set('local_players', String(local));
      target.searchParams.set('splitscreen', '1');
    }
  }
  if (fridge?.token && fridge?.game_url) {
    const hash = new URLSearchParams();
    hash.set('fridge_token', fridge.token);
    hash.set('web_game_url', fridge.game_url);
    if (fridge.update_url) hash.set('web_update_url', fridge.update_url);
    if (name) hash.set('name', name);
    target.hash = hash.toString();
  }
  return target.toString();
}

function buildDesktopCommand(room, localPlayers) {
  const parts = [
    '.\\mw2mp.exe',
    '--game_data_root=C:\\mw2-data\\game',
    '--update_data_root=C:\\mw2-data\\update',
    '--mw2mp_mod=bot_warfare',
  ];
  if (localPlayers > 1) parts.push(`--offline_user_count=${localPlayers}`);
  if (room?.relay?.url) parts.push(`--net_cozy_relay_url="${room.relay.url}"`);
  return parts.join(' ');
}

function FridgeStatus({ status, warming, onWarm, disabled }) {
  if (status === null) return <p>Checking your Cozy Fridge…</p>;
  if (status.reason === 'unavailable' || status.reason === 'fridge_unavailable') {
    return <p>Could not check your Cozy Fridge right now. Try again in a moment.</p>;
  }
  if (!status.ready) {
    return (
      <p>
        <span className="halo-dot cod-dot" aria-hidden="true" />
        Modern Warfare 2 is not in your Cozy Fridge yet. Freeze your own Xbox 360 copy and Title Update 6 under one of{' '}
        <code>{EXPECTED_FRIDGE_LABELS.join(', ')}</code> to play in your browser.
      </p>
    );
  }
  const labels = Array.isArray(status.libraries)
    ? status.libraries.map((lib) => lib?.label).filter(Boolean)
    : status.library_label ? [status.library_label] : [];
  return (
    <div className="cod-row">
      <p>
        <span className="halo-dot ok cod-dot" aria-hidden="true" />
        Modern Warfare 2 (Xbox 360 TU6) is ready in your Cozy Fridge
        {labels.length > 0 && ` (${labels.join(', ')})`}.
      </p>
      <button type="button" className="halo-btn" onClick={onWarm} disabled={disabled || warming}>
        {warming ? 'Warming…' : 'Warm map files'}
      </button>
    </div>
  );
}

function Mw2Lobby({ session, navigateTo = (url) => window.location.assign(url) }) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const coverOf = useArcadeCovers();
  const api = getUrl().replace(/\/+$/, '');
  const account = session?.user.id;
  const request = useMatchRequest(supabase, account);
  const mouse = useMouse(request, account, 'mw2');
  const { begin: beginLoad, stamp } = useArcadeLoad(session, 'shooter');
  const [meta, setMeta] = useState(null);
  const [rooms, setRooms] = useState([]);
  const [fridgeStatus, setFridgeStatus] = useState(null);
  const [warming, setWarming] = useState(false);
  const [localPlayers, setLocalPlayers] = useState(1);
  const [draft, setDraft] = useState(() => loadMatch(MATCH_KEY));
  const [listError, setListError] = useState('');
  const [toast, setToast] = useState('');
  const [desktopCopied, setDesktopCopied] = useState(false);
  const warmedRef = useRef('');
  const sentPlayersRef = useRef(null);
  const copyTimerRef = useRef(null);
  const rootRef = useRef(null);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const roomPath = account && code ? `mw2/rooms/${encodeURIComponent(code)}` : '';
  const { room, setRoom, roomProblem, error, busy, run, retry, leave } = useMatchRoom(roomPath, request, 2000);

  usePageTitle('Modern Warfare 2');
  useEffect(() => registerPageAgent(), []);

  const rules = meta || DEFAULT_META;
  const settings = room ? room.settings : fitSettings(rules, draft);
  const canEdit = !room || room.is_host;
  const fridgeReady = Boolean(fridgeStatus?.ready);

  useEffect(() => {
    if (!account) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let haveMeta = false;
    let id;
    const refresh = async () => {
      if (loading || document.hidden) return;
      loading = true;
      try {
        if (!haveMeta) {
          const next = await request('mw2/meta', 'GET', undefined, signal);
          setMeta(next);
          haveMeta = true;
        }
        if (code) clearInterval(id);
        else {
          const list = await request('mw2/rooms', 'GET', undefined, signal);
          setRooms(list.rooms || []);
        }
        setListError('');
      } catch (err) {
        if (signal.aborted) return;
        setListError(err.message);
        if (code) {
          clearInterval(id);
          id = setInterval(refresh, 4000);
        }
      } finally {
        loading = false;
      }
    };
    const onReturn = () => {
      if (document.hidden) return;
      haveMeta = false;
      refresh();
    };
    if (!code) id = setInterval(refresh, 4000);
    refresh();
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      controller.abort();
      clearInterval(id);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [account, code, request]);

  useEffect(() => {
    if (!account) {
      setFridgeStatus(null);
      return undefined;
    }
    let cancelled = false;
    let id = null;
    const check = async () => {
      const status = await request('mw2/fridge/status').catch(() => ({ ready: false, reason: 'unavailable' }));
      if (cancelled) return;
      setFridgeStatus(status);
      if (status?.reason?.endsWith('unavailable')) id = setTimeout(check, 10000);
    };
    check();
    return () => { cancelled = true; clearTimeout(id); };
  }, [account, request]);

  const wantedMap = meta && (!code || room) ? settings.map : '';
  useEffect(() => {
    if (!fridgeReady || !wantedMap || warmedRef.current === wantedMap) return undefined;
    const id = setTimeout(() => {
      request('mw2/fridge/warm', 'POST', { map: wantedMap })
        .then(() => { warmedRef.current = wantedMap; })
        .catch(() => {});
    }, MAP_SETTLE_MS);
    return () => clearTimeout(id);
  }, [fridgeReady, wantedMap, request]);

  const me = room?.members.find((m) => m.user_id === account);
  const joinedCode = me && room.code === code ? code : null;
  const readReservedPlayers = useEffectEvent(() => me?.local_players ?? 1);
  useEffect(() => () => { sentPlayersRef.current = null; }, [joinedCode]);

  useEffect(() => {
    if (!joinedCode) return;
    const previous = sentPlayersRef.current;
    if (previous?.count === localPlayers) return;
    const sent = { count: localPlayers, pending: Promise.resolve() };
    sentPlayersRef.current = sent;
    if (!previous && readReservedPlayers() === localPlayers) return;
    sent.pending = (previous?.pending ?? Promise.resolve()).then(async () => {
      if (sentPlayersRef.current !== sent) return;
      try {
        const next = await request(`mw2/rooms/${encodeURIComponent(joinedCode)}/ready`, 'POST', { local_players: localPlayers });
        if (sentPlayersRef.current !== sent) return;
        setRoom((prev) => (prev?.code === joinedCode
          ? { ...prev, members: next.members, total_human_players: next.total_human_players }
          : prev));
      } catch (err) {
        if (sentPlayersRef.current !== sent) return;
        sent.count = readReservedPlayers();
        setLocalPlayers(sent.count);
        setListError(err.message);
      }
    });
  }, [joinedCode, localPlayers, request, setRoom]);

  const warmNow = useCallback(async () => {
    if (!fridgeReady || warming) return;
    setWarming(true);
    try {
      await request('mw2/fridge/warm', 'POST', { map: settings.map });
      warmedRef.current = settings.map;
      setToast(`Warmed Cozy Fridge files for ${rules.maps.find((m) => m.id === settings.map)?.label || settings.map}.`);
    } catch (err) {
      setListError(err.message);
    } finally {
      setWarming(false);
    }
  }, [fridgeReady, warming, request, settings.map, rules.maps]);

  function change(patch) {
    const next = fitSettings(rules, { ...settings, ...patch });
    saveMatch(MATCH_KEY, next);
    setDraft(next);
    if (!room) return;
    run(async (send) => {
      const updated = await send(roomPath, 'PATCH', patch);
      setRoom((prev) => ({ ...prev, ...updated }));
    });
  }

  const roomSettingsPayload = () => ({
    map: settings.map,
    gametype: settings.gametype,
    bots: settings.bots,
    bot_difficulty: settings.bot_difficulty,
  });

  const play = () => run(async (send, signal) => {
    const load = beginLoad('mw2');
    try {
      const id = room ? room.code : (await hostRoom(send, 'mw2', roomSettingsPayload())).code;
      const path = `mw2/rooms/${encodeURIComponent(id)}`;
      if (localPlayers > 1 || !room) {
        await send(`${path}/ready`, 'POST', { local_players: localPlayers });
      }
      const current = await send(path);
      if (fridgeReady) {
        send('mw2/fridge/warm', 'POST', { map: current.settings.map }).catch(() => {});
      }
      const totalPlayers = Math.max(current.total_human_players || current.members?.length || 1, localPlayers);
      const myName = current.members?.find((m) => m.user_id === account)?.name || '';
      const target = buildMw2LaunchUrl(rules.client_url || DEFAULT_CLIENT_URL, {
        roomCode: current.code,
        wsUrl: current.relay?.url,
        settings: current.settings,
        isHost: current.is_host,
        players: totalPlayers,
        localPlayers,
        name: myName,
        fridge: current.fridge || null,
        apiOrigin: api,
      });
      if (!target) throw new Error('Modern Warfare 2 has no browser address right now.');
      const ops = [send(`${path}/launch`, 'POST').catch(() => {})];
      if (current.is_host) ops.push(send(`${path}/start`, 'POST').catch(() => {}));
      await Promise.all(ops);
      signal.throwIfAborted();
      load.session();
      load.left();
      rememberGame('mw2-maps');
      navigateTo(withMouse(target, 'mw2'));
    } catch (err) {
      load.fail(err);
      throw err;
    }
  });

  const invite = () => run(async (send, signal) => {
    const id = room ? room.code : (await hostRoom(send, 'mw2', roomSettingsPayload())).code;
    if (!room && localPlayers > 1) {
      await send(`mw2/rooms/${encodeURIComponent(id)}/ready`, 'POST', { local_players: localPlayers });
    }
    const link = `${window.location.origin}/arcade/mw2/${id}`;
    const copied = await copyText(link);
    if (signal.aborted) return;
    setToast(copied ? 'Invite link copied.' : link);
    if (!room) navigate(`/arcade/mw2/${id}`);
  });

  const kick = (userId, ban) => run(async (send) => {
    const next = await send(`${roomPath}/kick`, 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const rejoin = () => run(async (send) => {
    await send(`${roomPath}/join`, 'POST');
    retry();
  });

  const leaveRoom = () => leave(room.is_host ? '/close' : '/leave', () => {
    setToast('');
    navigate('/arcade/mw2');
  });

  const desktopCommand = buildDesktopCommand(room, localPlayers);
  const copyDesktopCommand = async () => {
    const copied = await copyText(desktopCommand);
    setDesktopCopied(copied);
    setToast(copied ? 'Desktop launch command copied.' : desktopCommand);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (copied) {
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setDesktopCopied(false);
      }, 2000);
    }
  };

  const noLibrary = fridgeStatus?.reason === 'no_mw2_library';
  const cannotPlay = busy || !meta || noLibrary;
  const otherRoomPlayers = room
    ? room.members.filter((m) => m.user_id !== account).reduce((sum, m) => sum + (m.local_players || 1), 0)
    : 0;
  const maxLocalPlayers = Math.max(1, Math.min(4, (room ? room.max_players : rules.max_players || 18) - otherRoomPlayers));
  const localPlayerOptions = LOCAL_PLAYERS.filter((opt) => opt.id <= maxLocalPlayers || opt.id === localPlayers);

  const { pads, anyConnected: padsConnected, confirmingBack } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: () => { if (!cannotPlay && !roomProblem && (!code || room)) play(); },
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? '/arcade/mw2' : '/arcade'); },
  });

  return (
    <main className="halo-lobby-page cod-lobby-page mw3-lobby-page mw2-lobby-page" ref={rootRef}>
      <LobbyBar title="Modern Warfare 2" />

      <div className="halo-lobby-wrap">
        <header className={`cod-hero ${session ? 'cod-hero-small' : ''}`}>
          <div>
            <p className="cod-hero-game">Call of Duty · Xbox 360 TU6</p>
            <h1>Modern Warfare 2</h1>
            <p className="cod-hero-lede">
              Play all 16 classic maps on the Xbox 360 TU6 WebGPU port with Bot Warfare AI, up to 4-player couch
              split-screen, and Cozy System Link rooms.
            </p>
          </div>
          <figure className="cod-hero-art"><ModeArt mode="mw2-maps" thumb={coverOf('mw2-maps')} /></figure>
        </header>

        {(error || listError) && <div className="halo-error" role="alert">{error || listError}{stamp(error)}</div>}
        {confirmingBack && <p className="halo-toast" role="status">Press B again to {room?.is_host ? 'close' : 'leave'} this room.</p>}
        {toast && !roomProblem && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening Modern Warfare 2…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Call of Duty: Modern Warfare 2" />
        ) : roomProblem ? (
          <section className="halo-card">
            <h2>{roomProblem.status === 404 ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.status === 404
                ? 'Rooms close when the host leaves or the server restarts. You can still start your own match.'
                : roomProblem.message}
            </p>
            <div className="halo-lobby-actions">
              <Link to="/arcade/mw2" className="halo-btn halo-btn-primary">Start your own match</Link>
              {roomProblem.code === KICKED && <button type="button" className="halo-btn" onClick={rejoin} disabled={busy}>Join again</button>}
            </div>
          </section>
        ) : code && !room ? (
          <section className="halo-card">
            <p role="status">Joining room <code>{code}</code>…</p>
            <Link className="halo-btn" to="/arcade/mw2">Back to lobby</Link>
          </section>
        ) : (
          <Tabs defaultValue="play" className="cod-tabs">
            <TabsList aria-label="Modern Warfare 2">
              <TabsTab value="play">Play</TabsTab>
              <TabsTab value="desktop">Desktop (mw2mp.exe)</TabsTab>
              <TabsTab value="controls">Controls</TabsTab>
            </TabsList>

            <TabsPanel value="play" className="halo-grid">
              <section className="halo-card halo-card-live" aria-label="Match">
                <FridgeStatus status={fridgeStatus} warming={warming} onWarm={warmNow} disabled={busy} />
                {canEdit ? (
                  <>
                    <Tiles
                      label="Map"
                      value={settings.map}
                      options={rules.maps}
                      disabled={busy}
                      onChange={(map) => change({ map })}
                    />
                    <div className="cod-picks">
                      <Pick
                        label="Gametype"
                        value={settings.gametype}
                        options={rules.gametypes}
                        disabled={busy}
                        onChange={(gametype) => change({ gametype })}
                      />
                      <label className="cod-pick">
                        <span>Bot Warfare ({settings.bots === 0 ? 'No bots' : `${settings.bots} ${settings.bots === 1 ? 'bot' : 'bots'}`})</span>
                        <input
                          type="range"
                          aria-label="Bot Warfare bots"
                          min={0}
                          max={rules.max_bots}
                          step={1}
                          value={settings.bots}
                          disabled={busy}
                          onChange={(e) => change({ bots: Number(e.target.value) })}
                        />
                      </label>
                      <Pick
                        label="Bot difficulty"
                        value={settings.bot_difficulty}
                        options={rules.bot_difficulties}
                        disabled={busy || settings.bots === 0}
                        onChange={(bot_difficulty) => change({ bot_difficulty })}
                      />
                      <Pick
                        label="Couch split-screen"
                        value={localPlayers}
                        options={localPlayerOptions}
                        disabled={busy}
                        onChange={(value) => setLocalPlayers(Number(value))}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <h2>{settings.map_label} · {settings.gametype_label}</h2>
                    <p>{guestNote(room)}</p>
                    <div className="cod-picks">
                      <Pick
                        label="Couch split-screen"
                        value={localPlayers}
                        options={localPlayerOptions}
                        disabled={busy}
                        onChange={(value) => setLocalPlayers(Number(value))}
                      />
                    </div>
                  </>
                )}
                <button type="button" className="halo-btn halo-btn-primary cod-play" onClick={play} disabled={cannotPlay}>
                  {busy ? 'Starting…' : 'Play in Browser'}
                </button>
                <p>
                  Streams your Xbox 360 TU6 files directly from your Cozy Fridge into the WebGPU port with System Link
                  enabled.
                </p>
              </section>

              <PartyPanel room={room} busy={busy || (!room && !meta)} onInvite={invite} onKick={kick} onLeave={leaveRoom}>
                {padsConnected && <p>Controllers: {pads.map((pad) => `P${pad.slot} · ${pad.name}`).join(', ')}</p>}
                {!room && (
                  <OpenRooms
                    base="/arcade/mw2"
                    disabled={busy}
                    rooms={rooms}
                    describe={(r) => `${r.settings.map_label} · ${r.settings.gametype_label}`}
                    onJoinCode={(id) => navigate(`/arcade/mw2/${encodeURIComponent(id)}`)}
                  />
                )}
              </PartyPanel>
            </TabsPanel>

            <TabsPanel value="desktop" className="halo-grid">
              <section className="halo-card" aria-label="Native Windows launch">
                <h2>Native Windows (mw2mp.exe)</h2>
                <p>
                  Play with native D3D12 performance and join the exact same Cozy System Link rooms as browser players.
                  Point <code>--game_data_root</code> and <code>--update_data_root</code> at your extracted Xbox 360
                  TU6 folders.
                </p>
                <pre><code>{desktopCommand}</code></pre>
                <div className="halo-lobby-actions">
                  <button type="button" className="halo-btn halo-btn-primary" onClick={copyDesktopCommand}>
                    {desktopCopied ? 'Copied' : 'Copy launch command'}
                  </button>
                </div>
                <ol className="cod-steps">
                  <li>Extract your Xbox 360 MW2 disc to <strong>game\</strong> and place TU6 <strong>default_mp.xex</strong> inside it.</li>
                  <li>Place TU6 <strong>patch_mp.ff</strong>, <strong>dlc1_ui_mp.ff</strong>, and <strong>dlc2_ui_mp.ff</strong> in <strong>update\</strong>.</li>
                  <li>Optional: place Bot Warfare under <strong>mods\bot_warfare\</strong> for full AI bots.</li>
                </ol>
              </section>
            </TabsPanel>

            <TabsPanel value="controls">
              <ControlsPanel mouse={mouse} keys={KEYS}>
                <p>Press <kbd>F9</kbd> inside the game to open the WebGPU drawer for audio, FPS, and System Link status.</p>
              </ControlsPanel>
            </TabsPanel>
          </Tabs>
        )}
        {session && (
          <p className="cod-foot">
            Everyone plays from their own Xbox 360 TU6 copy in Cozy Fridge or on disk. Cozy Commons does not host any
            Call of Duty files.
          </p>
        )}
      </div>
    </main>
  );
}

export default perArcadeAccount(Mw2Lobby);
