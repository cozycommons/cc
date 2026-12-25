import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeSession } from './useArcadeSession.js';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import { getUrl } from '../api';
import {
  ControlsPanel, MAP_SETTLE_MS, OpenRooms, PartyPanel, Pick, ROOM_LOST, RankBar, Tiles, botOptions, copyText, guestNote,
  hostRoom, loadMatch, saveMatch, useArcadeRequest, useMouse, useOnReturn, usePageTitle, useSavedGame,
} from './codLobby.jsx';
import { withMouse } from './mouse.js';
import Bo1Loadouts from './Bo1Loadouts.jsx';
import Bo1ZombiesOptions from './Bo1ZombiesOptions.jsx';
import { useBo1Files, useShareFiles } from './bo1Files.js';
import { knowsMap } from '../../../backend/arcade/bo1_web/parts.mjs';
import { points, rankOf, readProgress, withProgress } from '../../../backend/arcade/bo1_web/progress.mjs';
import { appendRulesParam, loadZombiesRules, saveZombiesRules } from '../../../backend/arcade/bo1_web/zombies-options.mjs';
import './halo-lobby.css';
import './cod-lobby.css';

const MATCH_KEY = 'arcade.bo1.match';
const CLIENT_URL_STORAGE_KEY = 'arcade.bo1.client_url';
const LEAVE_MS = 5000;

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Mouse'],
  ['Fire', 'Left click'],
  ['Aim', 'Right click'],
  ['Jump / Select', 'Space'],
  ['Crouch / Back', 'C'],
  ['Reload / Use', 'R or F'],
  ['Switch weapon', '1, 2 or mouse wheel'],
  ['Grenade', 'G or middle click'],
  ['Tactical', 'Q'],
  ['Knife', 'V or E'],
  ['Sprint', 'Shift'],
  ['Killstreaks and equipment', '3 to 6'],
  ['Scores', 'Tab'],
  ['Menus', 'Arrow keys'],
  ['Start / Pause', 'Enter, P or Esc'],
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

const DEFAULT_MP_BOTS = 9;
const DEFAULT_DRAFT = { mode: 'mp', map: 'mp_nuked', gametype: 'tdm', bots: DEFAULT_MP_BOTS };
const DEFAULT_BOT_DIFFICULTY = 'normal';
// The game cannot play without bots yet. It fills the teams when asked for none, so an older choice of none gets the usual number.
const botsOf = (settings) => (settings.mode === 'mp' ? settings.bots || DEFAULT_MP_BOTS : 0);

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
  const rawBots = modeChanged && patch.bots === undefined ? DEFAULT_MP_BOTS : botsOf({ mode: 'mp', bots: Number(next.bots) });
  return {
    ...snapped,
    bots: Math.max(1, Math.min(meta.max_bots ?? DEFAULT_META.max_bots, rawBots)),
    bot_difficulty: next.bot_difficulty || DEFAULT_BOT_DIFFICULTY,
  };
}

const playerCountOptions = (cap) => Array.from({ length: cap - 1 }, (_, i) => ({ id: i + 2, label: `${i + 2} players` }));

function loadSavedClientUrl() {
  try {
    return localStorage.getItem(CLIENT_URL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function playsFrom(gameUrl, api) {
  try {
    return new URL(gameUrl, api).origin === new URL(api).origin;
  } catch {
    return false;
  }
}

export function buildBo1LaunchUrl(baseUrl, { roomCode, wsUrl, mode, settings = null, isHost = false, classes = false, players = 1, friends = false, skipIntro = false, rules = [], name = '', fridge = null, profileToken = '', apiOrigin = '' }) {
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
    if (friends) target.searchParams.set('friends', '1');
    if (skipIntro) target.searchParams.set('skip_intro', '1');
    if (mode === 'zm' && isHost) appendRulesParam(target.searchParams, rules, settings.map);
  }
  if (mode === 'mp' && settings) {
    target.searchParams.set('gametype', settings.gametype);
    target.searchParams.set('bots', String(botsOf({ mode, bots: settings.bots })));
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

  if (fridgeStatus === null) return <p>Checking your Cozy Fridge…</p>;
  if (fridgeStatus.reason === 'unavailable' || fridgeStatus.reason === 'fridge_unavailable') {
    return <p>Could not check your Cozy Fridge right now. Try again in a moment.</p>;
  }
  if (fridgeStatus.ready && missing.length > 0) {
    return (
      <p>
        <span className="halo-dot cod-dot" aria-hidden="true" />
        Your Cozy Fridge is missing {missing.join(' and ')}.
      </p>
    );
  }
  return fridgeStatus.ready ? (
    <p>
      <span className="halo-dot ok cod-dot" aria-hidden="true" />
      Black Ops is ready in your Cozy Fridge.
    </p>
  ) : (
    <p>
      Black Ops is not in your Cozy Fridge yet. You can still play: open the game and drop in your own Xbox 360 disc
      image and title update 11.
    </p>
  );
}

function MatchFields({ meta, settings, bestRounds, disabled, onChange, zombiesRules, onZombiesRulesChange }) {
  const change = (patch) => onChange(snapSettings(meta, settings, patch));
  const gametypes = meta.gametypes || DEFAULT_META.gametypes;
  const maps = mapsForMode(meta, settings.mode);
  return (
    <>
      <SegmentedControl
        className="cod-modes"
        aria-label="Game"
        value={settings.mode}
        disabled={disabled}
        onValueChange={(mode) => { if (mode) change({ mode }); }}
      >
        <SegmentedControlItem value="mp">Multiplayer</SegmentedControlItem>
        <SegmentedControlItem value="zm">Zombies</SegmentedControlItem>
      </SegmentedControl>
      {maps.length > 0 ? (
        <Tiles
          label="Map"
          value={settings.map}
          options={maps.map((map) => ({ ...map, note: bestRounds[map.id] && `Best round ${bestRounds[map.id]}` }))}
          disabled={disabled}
          onChange={(map) => change({ map })}
        />
      ) : (
        <p>No {modeInfo(meta, settings.mode).label} maps are available right now.</p>
      )}
      {settings.mode === 'mp' && (
        <div className="cod-picks">
          <Pick
            label="Mode"
            value={settings.gametype}
            options={gametypesForMap(meta, settings.map).map((id) => ({ id, label: gametypes.find((g) => g.id === id)?.label || id }))}
            disabled={disabled}
            onChange={(gametype) => change({ gametype })}
          />
          <Pick
            label="Bots"
            value={botsOf(settings)}
            options={botOptions(meta.max_bots ?? DEFAULT_META.max_bots).filter(({ id }) => id > 0)}
            disabled={disabled}
            onChange={(bots) => change({ bots: Number(bots) })}
          />
          <Pick
            label="Bot difficulty"
            value={settings.bot_difficulty || DEFAULT_BOT_DIFFICULTY}
            options={meta.bot_difficulties || DEFAULT_META.bot_difficulties}
            disabled={disabled}
            onChange={(bot_difficulty) => change({ bot_difficulty })}
          />
        </div>
      )}
      {settings.mode === 'zm' && (
        <Bo1ZombiesOptions map={settings.map} value={zombiesRules} disabled={disabled} onChange={onZombiesRulesChange} />
      )}
    </>
  );
}

function RankSummary({ bytes }) {
  const { level, prestige, fraction, left, next, points: balance } = rankOf(bytes);
  const unlocks = next ? `Level ${next.level} unlocks ${next.labels.join(' and ')}` : 'Every level is unlocked';
  return (
    <RankBar
      level={level}
      title={prestige ? `Prestige ${prestige}, level ${level}` : `Level ${level}`}
      fraction={fraction}
      left={left}
      note={bytes ? `${points(balance)} to spend · ${unlocks}` : 'Play a Multiplayer match to start your rank.'}
    />
  );
}

function ZombiesNote({ room }) {
  const host = room?.members.find((m) => m.is_host);
  if (room && !room.is_host && room.alone) return <p>{host?.name || 'The host'} is playing a solo game, and nobody can join those. Ask them to come back to this page and press Play.</p>;
  if (room && !room.is_host && host?.connected) return <p>If the game is already running, you join when the round ends or in the next game.</p>;
  if (!room) return <p>Goes straight into your map. To play with friends, invite them first, then press Play.</p>;
  if (room.members.length < 2) return <p>Nobody else is here yet. Press Play whenever you like. Friends who come later join from the same link.</p>;
  return <p>Everyone presses Play. The game starts when all {room.members.length} of you are in.</p>;
}

function MapFiles({ room, userId, percent }) {
  const map = room.settings.map_label;
  const whole = knowsMap(room.settings.map);
  const behind = room.members.filter((m) => m.user_id !== userId && !m.connected && m.files != null && m.files < 100);
  return (
    <>
      {room.is_host && behind.map((m) => (
        <p key={m.user_id}>{m.name} is still getting the map ({m.files}%). You can start now, and they join when it has loaded.</p>
      ))}
      {percent != null && (
        <p>
          {percent === 100 && whole && <span className="halo-dot ok cod-dot" aria-hidden="true" />}
          {percent < 100 && `Getting ${map} ready on this computer: ${percent}%. You can press Play now, it just takes longer to load.`}
          {percent === 100 && (whole
            ? `${map} is ready on this computer.`
            : `The main files for ${map} are on this computer. The rest loads when you play.`)}
        </p>
      )}
    </>
  );
}

function useBestRounds(request, session) {
  const [bestRounds, setBestRounds] = useState({});
  const load = useCallback(async () => {
    const { best_by_map: rows = [] } = await request('matches?game=bo1');
    setBestRounds(Object.fromEntries(rows.filter((row) => row.extras?.round).map((row) => [row.map, row.extras.round])));
  }, [request]);
  useOnReturn(session, load);
  return bestRounds;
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
  const request = useArcadeRequest(supabase, 'Black Ops 1');
  const mouse = useMouse(request, session, 'bo1');
  const [saved, updateSaved, savedFailed] = useSavedGame(request, 'web-profiles/bo1', session);
  const bestRounds = useBestRounds(request, session);
  const lastSettings = useRef(null);
  const stopPolling = useRef(() => {});
  const warmedRef = useRef('');
  const [liveMeta, setMeta] = useState(null);
  const [rooms, setRooms] = useState([]);
  const [fridgeStatus, setFridgeStatus] = useState(null);
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [draft, setDraft] = useState(() => loadMatch(MATCH_KEY));
  const [zombiesRules, setZombiesRules] = useState(loadZombiesRules);
  const [customClientUrl, setCustomClientUrl] = useState(loadSavedClientUrl);
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState('');
  const [linkError, setLinkError] = useState('');
  const [toast, setToast] = useState('');
  usePageTitle('Black Ops');

  const meta = liveMeta || DEFAULT_META;
  const settings = room ? room.settings : snapSettings(meta, draft || DEFAULT_DRAFT, {});
  const canEdit = !room || room.is_host;
  const gameName = modeInfo(meta, settings.mode).label;
  const progress = useMemo(() => (saved ? readProgress(saved.files) : null), [saved]);

  useEffect(() => {
    if (!session) return undefined;
    let cancelled = false;
    let id = null;
    const refresh = async () => {
      let again = !code;
      try {
        const [m, list] = await Promise.all([request('bo1/meta'), request('bo1/rooms')]);
        if (cancelled) return;
        setMeta(m);
        setRooms(list.rooms || []);
        setLinkError('');
      } catch (err) {
        if (cancelled) return;
        setLinkError(err.message);
        again = true;
      }
      if (again) id = setTimeout(refresh, 4000);
    };
    refresh();
    return () => { cancelled = true; clearTimeout(id); };
  }, [session, code, request]);

  useEffect(() => {
    if (!session) { setFridgeStatus(null); return undefined; }
    let cancelled = false;
    let id = null;
    const check = async () => {
      const status = await request('bo1/fridge/status').catch(() => ({ ready: false, reason: 'unavailable' }));
      if (cancelled) return;
      setFridgeStatus(status);
      if (/unavailable$/.test(status?.reason || '')) id = setTimeout(check, 10000);
    };
    check();
    return () => { cancelled = true; clearTimeout(id); };
  }, [session, request]);

  const fridgeReady = Boolean(fridgeStatus?.ready);
  const wantedMode = settings.mode;
  const wantedMap = liveMeta && (!code || room) ? settings.map : '';

  useEffect(() => {
    if (!fridgeReady || !wantedMap) return undefined;
    const key = `${wantedMode}:${wantedMap}`;
    if (warmedRef.current === key) return undefined;
    const id = setTimeout(() => {
      request('bo1/fridge/warm', 'POST', { mode: wantedMode, map: wantedMap })
        .then(() => { warmedRef.current = key; })
        .catch(() => {});
    }, MAP_SETTLE_MS);
    return () => clearTimeout(id);
  }, [fridgeReady, wantedMode, wantedMap, request]);

  useEffect(() => {
    if (!leaving) return undefined;
    const unlock = () => {
      setLeaving(false);
      setLaunching(false);
    };
    const id = setTimeout(unlock, LEAVE_MS);
    window.addEventListener('pageshow', unlock);
    return () => { clearTimeout(id); window.removeEventListener('pageshow', unlock); };
  }, [leaving]);

  const loseRoom = useCallback((err) => {
    setRoom(null);
    setError('');
    setLinkError('');
    setRoomProblem({ closed: err.status === 404, message: err.message });
  }, []);

  // Signing in hands out a new session object whenever the player comes back to this tab. The room stays on screen.
  const userId = session?.user.id;
  useEffect(() => {
    setRoom(null);
    setRoomProblem(null);
    if (!userId || !code) return undefined;
    let cancelled = false;
    let id = null;
    let pending = null;
    const poll = async () => {
      try {
        const state = await request(`bo1/rooms/${encodeURIComponent(code)}`);
        if (cancelled) return;
        lastSettings.current = state.settings;
        setRoom(state);
        setLinkError('');
      } catch (err) {
        if (cancelled) return;
        if (ROOM_LOST.has(err.status)) {
          clearInterval(id);
          loseRoom(err);
        } else {
          setLinkError(err.message);
        }
      }
    };
    const tick = () => { pending ??= poll().finally(() => { pending = null; }); };
    const stop = () => { cancelled = true; clearInterval(id); return pending; };
    stopPolling.current = stop;
    id = setInterval(tick, 2000);
    tick();
    return () => { stop(); };
  }, [userId, code, request, loseRoom]);

  const me = room?.members.find((m) => m.user_id === userId);
  const filesPercent = useBo1Files({
    api,
    enabled: fridgeReady && me && !me.connected && !launching && playsFrom(resolvedClientUrl(settings.mode), api),
    token: room?.fridge?.token,
    mode: settings.mode,
    map: settings.map,
  });
  useShareFiles({ request, room, userId, percent: filesPercent });

  const roomPath = (id, suffix = '') => `bo1/rooms/${encodeURIComponent(id)}${suffix}`;

  async function run(action) {
    setBusy(true); setError(''); setToast('');
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function change(next) {
    const remembered = { ...next, max_players: undefined };
    saveMatch(MATCH_KEY, remembered);
    setDraft(remembered);
    if (!room) return;
    run(async () => {
      const updated = await request(roomPath(room.code), 'PATCH', next);
      setRoom((prev) => ({ ...prev, ...updated }));
    });
  }

  const openRoom = async (wanted) => (room ? room.code : (await hostRoom(request, 'bo1', wanted)).code);

  const reopenRoom = () => run(async () => {
    const last = lastSettings.current || { mode: code.startsWith('mp') ? 'mp' : 'zm' };
    navigate(`/arcade/bo1/${await openRoom(snapSettings(meta, DEFAULT_DRAFT, last))}`);
  });

  const invite = () => run(async () => {
    const id = await openRoom(settings);
    const link = `${window.location.origin}/arcade/bo1/${id}`;
    if (!room) navigate(`/arcade/bo1/${id}`);
    setToast(await copyText(link) ? 'Invite link copied.' : link);
  });

  const kick = (userId, ban) => run(async () => {
    const next = await request(roomPath(room.code, '/kick'), 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  // Reading a room also joins it, so a reading that lands after the leave would put the player back in.
  const leaveRoom = () => run(async () => {
    await stopPolling.current();
    await request(roomPath(room.code, room.is_host ? '/close' : '/leave'), 'POST').catch(() => {});
    navigate('/arcade/bo1');
  });

  // The game keeps its own copy while it runs, and stops saving once the account copy changes under it.
  async function gameIsOpen() {
    const { rooms: open = [] } = await request('bo1/rooms');
    const mine = room?.code || open.find((r) => r.is_host)?.code;
    if (!mine) return false;
    const { members } = await request(roomPath(mine));
    return members.some((m) => m.user_id === session.user.id && m.connected);
  }

  const editLoadout = (edit) => run(async () => {
    if (await gameIsOpen()) throw new Error('Black Ops is open in another tab or device. Close it first, or that match will not save.');
    await updateSaved((files) => {
      const latest = readProgress(files);
      if (!latest) throw new Error('Your saved classes could not be read. Play a match, then try again.');
      return withProgress(files, edit(latest));
    });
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

  async function play({ classes = false } = {}) {
    setError(''); setToast('');
    setLaunching(true);
    try {
      const warm = (mode, map) => {
        const key = `${mode}:${map}`;
        if (!fridgeReady || !mode || !map || warmedRef.current === key) return;
        warmedRef.current = key;
        request('bo1/fridge/warm', 'POST', { mode, map }).catch(() => {
          if (warmedRef.current === key) warmedRef.current = '';
        });
      };
      const profilePromise = request('web-profiles/bo1/token', 'POST').catch(() => null);
      warm(settings?.mode, settings?.map);
      const id = await openRoom(settings);
      const [current, profile] = await Promise.all([
        request(roomPath(id)),
        profilePromise,
      ]);
      const alone = !room && current.settings.mode === 'zm' && !(current.members?.length > 1);
      const target = buildBo1LaunchUrl(resolvedClientUrl(current.settings.mode), {
        roomCode: current.code,
        wsUrl: current.relay?.url,
        mode: current.settings.mode,
        settings: current.settings,
        isHost: current.is_host,
        classes,
        players: current.members?.length || 1,
        friends: Boolean(room) && current.settings.mode === 'zm',
        skipIntro: alone && Boolean(bestRounds[current.settings.map]),
        rules: zombiesRules,
        name: current.members?.find((m) => m.user_id === session?.user?.id)?.name || '',
        fridge: current.fridge || null,
        profileToken: profile?.token || '',
        apiOrigin: api,
      });
      if (!target) throw new Error('Enter a valid game address (https:// or localhost) before launching.');
      warm(current.settings.mode, current.settings.map);
      const ready = [request(roomPath(id, '/launch'), 'POST').catch(() => {})];
      if (current.is_host && !classes) ready.push(request(roomPath(id, `/start${alone ? '?alone=1' : ''}`), 'POST').catch(() => {}));
      await Promise.all(ready);
      rememberGame('bo1');
      navigateTo(withMouse(target, 'bo1'));
      setLeaving(true);
    } catch (err) {
      setLaunching(false);
      if (room && ROOM_LOST.has(err.status)) loseRoom(err);
      else setError(err.message);
    }
  }

  function copyNativeSyncCommand() {
    if (!room?.fridge?.token || !room?.fridge?.game_url) return;
    const base = room.fridge.game_url.replace(/\/game\/$/, '');
    const cmd = `py -I tools/cozy_bo1.py sync --fridge-url ${base} --token ${room.fridge.token} --out bo1-data --mode ${room.settings.mode} --map ${room.settings.map}`;
    copyDone(cmd, 'Windows download command copied.');
  }

  async function copyDone(text, done) {
    setToast(await copyText(text) ? done : text);
  }

  const activeClientUrl = resolvedClientUrl(settings.mode);
  const modeMaps = mapsForMode(meta, settings.mode);
  const noWebGpu = typeof navigator !== 'undefined' && !navigator.gpu;
  const soloBlocked = Boolean(room?.alone && !room.is_host);
  const cannotPlay = busy || launching || !liveMeta || !activeClientUrl || soloBlocked || (!room && modeMaps.length === 0);

  return (
    <main className="halo-lobby-page cod-lobby-page bo1-lobby-page">
      <LobbyBar title="Black Ops" />

      <div className="halo-lobby-wrap">
        <header className={`cod-hero ${session === null ? '' : 'cod-hero-small'}`}>
          <div>
            <p className="cod-hero-game">Call of Duty</p>
            <h1>Black Ops</h1>
            {saved && settings.mode === 'mp' ? <RankSummary bytes={progress} /> : (
              <p className="cod-hero-lede">
                Hold out in Kino der Toten or fight over Nuketown, right in your browser. Zombies takes up to 4 players and
                Multiplayer up to 18.
              </p>
            )}
          </div>
          <figure className="cod-hero-art"><ModeArt mode="bo1" thumb={coverOf('bo1')} /></figure>
        </header>

        {(error || linkError) && <div className="halo-error" role="alert">{error || linkError}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening the Black Ops lobby…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Call of Duty: Black Ops" />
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
              <Link to="/arcade/bo1" className="halo-btn">Back to Black Ops</Link>
            </div>
          </section>
        ) : code && !room ? (
          <section className="halo-card">
            <p>Joining room <code>{code}</code>…</p>
            <Link to="/arcade/bo1" className="halo-btn">Back to Black Ops</Link>
          </section>
        ) : (
          <Tabs defaultValue="play" className="cod-tabs">
            <TabsList aria-label="Black Ops">
              <TabsTab value="play">Play</TabsTab>
              <TabsTab value="loadouts">Loadouts</TabsTab>
              <TabsTab value="controls">Controls</TabsTab>
            </TabsList>

            <TabsPanel value="play" className="halo-grid">
              <section className="halo-card halo-card-live" aria-label="Match">
                {canEdit ? (
                  <MatchFields
                    meta={meta}
                    settings={settings}
                    bestRounds={bestRounds}
                    disabled={busy || launching}
                    onChange={change}
                    zombiesRules={zombiesRules}
                    onZombiesRulesChange={(next) => setZombiesRules(saveZombiesRules(next))}
                  />
                ) : (
                  <>
                    <h2>{settings.map_label} · {settings.gametype_label}</h2>
                    {!room.alone && <p>{guestNote(room)}</p>}
                  </>
                )}
                {!activeClientUrl && (
                  <label className="cod-row">
                    <span>Game address</span>
                    <input
                      className="halo-select"
                      type="url"
                      placeholder="https://… or http://localhost:8088/"
                      value={customClientUrl}
                      onChange={(e) => updateCustomClientUrl(e.target.value)}
                    />
                  </label>
                )}
                <button type="button" className="halo-btn halo-btn-primary cod-play" onClick={() => play()} disabled={cannotPlay}>
                  {launching ? 'Opening Black Ops…' : `Play ${gameName}`}
                </button>
                {noWebGpu && (
                  <p className="cod-warn">
                    This browser cannot run Black Ops because WebGPU is unavailable. Try Chrome or Edge on a computer.
                  </p>
                )}
                {room && <MapFiles room={room} userId={session.user.id} percent={filesPercent} />}
                {settings.mode === 'mp'
                  ? <p>Goes straight into the match. The next one starts 30 seconds after it ends.</p>
                  : <ZombiesNote room={room} />}
                <GameFiles fridgeStatus={fridgeStatus} />
              </section>
              <PartyPanel room={room} bots={botsOf(settings)} wholeMap={knowsMap(settings.map)} busy={busy || launching || !liveMeta} onInvite={soloBlocked ? null : invite} onKick={kick} onLeave={leaveRoom}>
                {!room && (
                  <OpenRooms
                    base="/arcade/bo1"
                    rooms={rooms}
                    disabled={busy || launching || !liveMeta}
                    describe={(r) => `${r.settings.mode_label} · ${r.settings.map_label} · ${r.settings.gametype_label}`}
                    onJoinCode={(id) => navigate(`/arcade/bo1/${encodeURIComponent(id)}`)}
                  />
                )}
                {room && (
                  <details className="cod-details">
                    <summary>Room address and Windows setup</summary>
                    {room.is_host && (
                      <Pick
                        label="Room size"
                        value={settings.max_players}
                        options={playerCountOptions(modeInfo(meta, settings.mode).max_players)}
                        disabled={busy || launching}
                        onChange={(n) => change(snapSettings(meta, settings, { max_players: Number(n) }))}
                      />
                    )}
                    <ul className="cod-list">
                      {room.members.filter((m) => m.ip).map((m) => (
                        <li key={m.user_id} className="cod-row"><span>{m.name}’s address</span><code>{m.ip}</code></li>
                      ))}
                    </ul>
                    <div className="halo-lobby-actions">
                      {room.relay?.url && (
                        <button type="button" className="halo-btn" onClick={() => copyDone(room.relay.url, 'Room relay address copied.')}>
                          Copy room relay address
                        </button>
                      )}
                      {room.fridge?.token && (
                        <button type="button" className="halo-btn" onClick={copyNativeSyncCommand} disabled={busy}>
                          Copy Windows download command
                        </button>
                      )}
                    </div>
                  </details>
                )}
              </PartyPanel>
            </TabsPanel>

            <TabsPanel value="loadouts" className="halo-grid cod-loadouts">
              {saved ? (
                <Bo1Loadouts bytes={progress} busy={busy || launching} onEdit={editLoadout}>
                  {settings.mode === 'mp' && (
                    <>
                      <p>Face paint, reticles, emblem and clan tag are in the game’s own editor.</p>
                      <button type="button" className="halo-btn" onClick={() => play({ classes: true })} disabled={cannotPlay}>
                        {launching ? 'Opening Black Ops…' : 'Open the game’s editor'}
                      </button>
                    </>
                  )}
                </Bo1Loadouts>
              ) : <section className="halo-card"><p>{savedFailed ? 'Could not load your classes right now.' : 'Loading your classes…'}</p></section>}
            </TabsPanel>

            <TabsPanel value="controls"><ControlsPanel mouse={mouse} keys={KEYS} /></TabsPanel>
          </Tabs>
        )}
        {session && <p className="cod-foot">Cozy Commons does not host any Call of Duty files. The game runs from your own copy.</p>}
      </div>
    </main>
  );
}
