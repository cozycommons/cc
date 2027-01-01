import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Radio, RadioGroup } from '@/components/ui/radio';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { registerPageAgent } from '@/components/ui/agent';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { useArcadeLoad } from '../perf/useArcadeLoad.jsx';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import {
  ControlsPanel, KICKED, MAP_SETTLE_MS, OpenRooms, copyText, guestNote,
  hostRoom, loadMatch, saveMatch, useMatchRequest, useMatchRoom, useMouse, usePageTitle,
} from './codLobby.jsx';
import { useCouchGamepads } from './useCouchGamepads.js';
import { withMouse } from './mouse.js';
import './halo-lobby.css';
import './cod-lobby.css';
import './mw2-lobby.css';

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

const MW2_MAP_DETAILS = {
  mp_rust: {
    size: 'Small',
    subtitle: 'Oil Yard',
    biome: 'desert',
    favorite: true,
    description: 'Tiny desert oil yard built for nonstop 1v1s and quickscopes.',
  },
  mp_terminal: {
    size: 'Medium',
    subtitle: 'Airport',
    biome: 'airport',
    favorite: true,
    description: 'Iconic airport concourse, cockpit choke points, and tarmac lanes.',
  },
  mp_highrise: {
    size: 'Medium',
    subtitle: 'Rooftops',
    biome: 'rooftop',
    favorite: true,
    description: 'Twin office towers, rooftop helipad, and cross-map sniper sightlines.',
  },
  mp_boneyard: {
    size: 'Small',
    subtitle: 'Airplane Graveyard',
    biome: 'desert',
    favorite: true,
    description: 'Fast-paced fuselage lanes and tight warehouse flanks.',
  },
  mp_favela: {
    size: 'Medium',
    subtitle: 'Tight Alleys',
    biome: 'favela',
    favorite: true,
    description: 'Vertical hillside alleys, rooftops, and close-quarters ambushes.',
  },
  mp_afghan: {
    size: 'Large',
    subtitle: 'Crash Site',
    biome: 'desert',
    favorite: true,
    description: 'C-130 desert crater ringed by bunker cliffs and poppy fields.',
  },
  mp_estate: {
    size: 'Large',
    subtitle: 'Woods & Cabin',
    biome: 'forest',
    favorite: false,
    description: 'Hillside lodge overlooking forested approaches and a boathouse.',
  },
  mp_nightshift: {
    size: 'Medium',
    subtitle: 'Urban Flats',
    biome: 'urban',
    favorite: false,
    description: 'Run-down apartments, central corridor fights, and alley flanks.',
  },
  mp_quarry: {
    size: 'Large',
    subtitle: 'Stone Pit',
    biome: 'urban',
    favorite: false,
    description: 'Multi-level limestone blocks, industrial catwalks, and loading bays.',
  },
  mp_checkpoint: {
    size: 'Medium',
    subtitle: 'Market Rooftops',
    biome: 'favela',
    favorite: false,
    description: 'Layered brick courtyards, rooftops, and tight street corners.',
  },
  mp_rundown: {
    size: 'Medium',
    subtitle: 'River Bridges',
    biome: 'forest',
    favorite: false,
    description: 'Village split by a canal with three contested bridge crossings.',
  },
  mp_derail: {
    size: 'Large',
    subtitle: 'Snow Train',
    biome: 'snow',
    favorite: false,
    description: 'Wrecked freight train across a wide snowy valley for long-range fights.',
  },
  mp_subbase: {
    size: 'Medium',
    subtitle: 'Snowy Docks',
    biome: 'snow',
    favorite: false,
    description: 'Russian naval yard with submarine drydocks and snowy roofs.',
  },
  mp_underpass: {
    size: 'Medium',
    subtitle: 'Rainy Highway',
    biome: 'rain',
    favorite: false,
    description: 'Overcast viaducts, muddy embankments, and elevated sightlines.',
  },
  mp_brecourt: {
    size: 'Large',
    subtitle: 'Open Snipers',
    biome: 'forest',
    favorite: false,
    description: 'Wide grassy fields, sniper hedges, and a frantic center bunker.',
  },
  mp_invasion: {
    size: 'Medium',
    subtitle: 'Desert Town',
    biome: 'desert',
    favorite: false,
    description: 'Bombed-out city streets, palace courtyard, and clear lane control.',
  },
};

const DEFAULT_MAP_DETAIL = {
  size: 'Medium',
  subtitle: 'Classic Map',
  biome: 'urban',
  favorite: false,
  description: 'Classic Modern Warfare 2 multiplayer battleground.',
};

const GAMETYPE_DESCRIPTIONS = {
  war: 'Two teams. First to 75 kills wins.',
  dm: 'Every player for themselves.',
  dom: 'Capture and hold A, B, and C flags.',
  sd: 'One life per round. Plant or defuse.',
};

const MAP_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'favorites', label: 'Fan Favorites' },
  { id: 'small', label: 'Small' },
  { id: 'medium', label: 'Medium' },
  { id: 'large', label: 'Large' },
];

const BOT_PRESETS = [0, 4, 6, 8, 10];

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
  { id: 1, label: '1P Solo' },
  { id: 2, label: '2P Split' },
  { id: 3, label: '3P Split' },
  { id: 4, label: '4P Split' },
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
  ['Toggle menu overlay', 'F9'],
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

function enrichMap(map) {
  return { ...DEFAULT_MAP_DETAIL, ...MW2_MAP_DETAILS[map.id], ...map };
}

function ReadinessBar({ status, warming, onWarm, disabled }) {
  if (status === null) {
    return (
      <div className="mw2-ready-bar">
        <span className="mw2-ready-state">
          <span className="halo-dot" aria-hidden="true" />
          Checking game files…
        </span>
      </div>
    );
  }
  if (status.reason === 'unavailable' || status.reason === 'fridge_unavailable') {
    return (
      <div className="mw2-ready-bar">
        <span className="mw2-ready-state">
          <span className="halo-dot" aria-hidden="true" />
          Could not check your game files right now. Retrying…
        </span>
      </div>
    );
  }
  if (!status.ready) {
    return (
      <div className="mw2-ready-bar">
        <p>
          <span className="halo-dot cod-dot" aria-hidden="true" />
          Modern Warfare 2 is not in your Cozy Fridge yet. Freeze your own copy under one of{' '}
          <code>{EXPECTED_FRIDGE_LABELS.join(', ')}</code> to play in your browser.
        </p>
      </div>
    );
  }
  return (
    <div className="mw2-ready-bar">
      <span className="mw2-ready-state">
        <span className="halo-dot ok" aria-hidden="true" />
        Ready to play
      </span>
      <button type="button" className="halo-btn mw2-preload-btn" onClick={onWarm} disabled={disabled || warming}>
        {warming ? 'Preloading…' : 'Preload map'}
      </button>
    </div>
  );
}

function SplitScreenPicker({
  localPlayers,
  maxLocalPlayers,
  busy,
  padsConnected,
  pads,
  onChange,
}) {
  return (
    <div className="mw2-control-row">
      <div className="mw2-control-label-row">
        <span className="mw2-control-label">Players on this screen</span>
        {padsConnected && (
          <span className="mw2-pad-badge" role="status">
            {pads.length} {pads.length === 1 ? 'controller' : 'controllers'} connected
          </span>
        )}
      </div>
      <SegmentedControl
        className="mw2-seg"
        aria-label="Players on this screen"
        value={String(localPlayers)}
        disabled={busy}
        onValueChange={(next) => { if (next) onChange(Number(next)); }}
      >
        {LOCAL_PLAYERS.map((opt) => (
          <SegmentedControlItem
            key={opt.id}
            value={String(opt.id)}
            disabled={busy || (opt.id > maxLocalPlayers && opt.id !== localPlayers)}
          >
            {opt.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      <p className="mw2-control-help">
        Plug in controllers to play up to 4-player couch split-screen on one device.
      </p>
    </div>
  );
}

function Mw2Lobby({ session, navigateTo = (url) => window.location.assign(url) }) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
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
  const [mapFilter, setMapFilter] = useState('all');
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

  const enrichedMaps = useMemo(() => rules.maps.map(enrichMap), [rules.maps]);

  const filteredMaps = useMemo(() => {
    if (mapFilter === 'favorites') return enrichedMaps.filter((m) => m.favorite);
    if (mapFilter === 'small') return enrichedMaps.filter((m) => m.size === 'Small');
    if (mapFilter === 'medium') return enrichedMaps.filter((m) => m.size === 'Medium');
    if (mapFilter === 'large') return enrichedMaps.filter((m) => m.size === 'Large');
    return enrichedMaps;
  }, [enrichedMaps, mapFilter]);

  const selectedMap = useMemo(() => {
    const found = enrichedMaps.find((m) => m.id === settings.map);
    if (found) return found;
    return enrichMap({ id: settings.map, label: settings.map_label || settings.map });
  }, [enrichedMaps, settings.map, settings.map_label]);

  const selectedModeLabel = settings.gametype_label
    || rules.gametypes.find((g) => g.id === settings.gametype)?.label
    || 'Team Deathmatch';

  const selectedDifficultyLabel = settings.bot_difficulty_label
    || rules.bot_difficulties.find((d) => d.id === settings.bot_difficulty)?.label
    || 'Regular';

  const botOptions = useMemo(() => {
    const max = rules.max_bots ?? 10;
    const values = new Set(BOT_PRESETS.filter((n) => n <= max));
    if (typeof settings.bots === 'number' && settings.bots >= 0 && settings.bots <= max) {
      values.add(settings.bots);
    }
    return [...values].sort((a, b) => a - b);
  }, [rules.max_bots, settings.bots]);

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
      setToast(`Preloaded files for ${selectedMap.label}.`);
    } catch (err) {
      setListError(err.message);
    } finally {
      setWarming(false);
    }
  }, [fridgeReady, warming, request, settings.map, selectedMap.label]);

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
    setToast(copied ? 'Launch command copied.' : desktopCommand);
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
  const displayPlayers = room ? Math.max(room.total_human_players ?? room.member_count ?? 1, localPlayers) : localPlayers;
  const matchSummary = settings.bots > 0
    ? `${selectedModeLabel} · ${settings.bots} ${selectedDifficultyLabel} ${settings.bots === 1 ? 'bot' : 'bots'} · ${displayPlayers} ${displayPlayers === 1 ? 'player' : 'players'}`
    : `${selectedModeLabel} · No bots · ${displayPlayers > 1 ? `${displayPlayers} players` : 'Friends only'}`;

  const { pads, anyConnected: padsConnected, confirmingBack } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: () => { if (!cannotPlay && !roomProblem && (!code || room)) play(); },
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? '/arcade/mw2' : '/arcade'); },
  });

  return (
    <main className="halo-lobby-page cod-lobby-page mw2-lobby-page" ref={rootRef}>
      <LobbyBar title="Modern Warfare 2" />

      <div className="halo-lobby-wrap">
        {session ? (
          <header className="mw2-header">
            <h1>Modern Warfare 2</h1>
            <span className="mw2-header-meta">
              {room ? (
                <>Room <code>{room.code}</code></>
              ) : (
                `${rules.maps.length} Classic Maps`
              )}
            </span>
          </header>
        ) : (
          <header className="mw2-header-signed-out">
            <p className="mw2-eyebrow">Call of Duty</p>
            <h1>Modern Warfare 2</h1>
            <p className="mw2-header-sub">
              16 classic maps with AI bots, up to 4-player split-screen, and instant private rooms with friends.
            </p>
          </header>
        )}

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
          <Tabs defaultValue="play" className="cod-tabs mw2-tabs">
            <TabsList aria-label="Modern Warfare 2">
              <TabsTab value="play">Play</TabsTab>
              <TabsTab value="controls">Controls</TabsTab>
              <TabsTab value="desktop">Windows PC App</TabsTab>
            </TabsList>

            <TabsPanel value="play" className="mw2-layout">
              <div className="mw2-main">
                <section className="mw2-spotlight-wrap" aria-label="Selected match">
                  <div className="mw2-spotlight" data-biome={selectedMap.biome}>
                    <div className="mw2-spotlight-info">
                      <div className="mw2-spotlight-pills">
                        <span className="mw2-pill">{selectedMap.size}</span>
                        <span className="mw2-pill mw2-pill-biome">{selectedMap.subtitle}</span>
                        {room && !room.is_host && <span className="mw2-pill mw2-pill-host">Host’s Match</span>}
                      </div>
                      <h2>{selectedMap.label}</h2>
                      <p className="mw2-spotlight-desc">{selectedMap.description}</p>
                      <p className="mw2-spotlight-summary">{matchSummary}</p>
                      {room && !room.is_host && <p className="mw2-guest-note">{guestNote(room)}</p>}
                    </div>
                    <div className="mw2-spotlight-actions">
                      <button
                        type="button"
                        className="mw2-play-btn"
                        onClick={play}
                        disabled={cannotPlay}
                      >
                        {busy ? 'Starting…' : 'Play Now'}
                      </button>
                      <button
                        type="button"
                        className="halo-btn halo-btn-gold mw2-invite-btn"
                        onClick={invite}
                        disabled={busy || (!room && !meta)}
                      >
                        {room ? 'Copy Invite Link' : 'Invite Friends'}
                      </button>
                    </div>
                  </div>
                  <ReadinessBar status={fridgeStatus} warming={warming} onWarm={warmNow} disabled={busy} />
                </section>

                {canEdit ? (
                  <>
                    <section className="mw2-section" aria-label="Game mode">
                      <div className="mw2-section-head">
                        <div className="mw2-section-title">
                          <span className="mw2-step-num" aria-hidden="true">01</span>
                          <h3>Game Mode</h3>
                        </div>
                      </div>
                      <RadioGroup
                        className="mw2-modes"
                        aria-label="Game mode"
                        value={settings.gametype}
                        disabled={busy}
                        onValueChange={(gametype) => change({ gametype })}
                      >
                        {rules.gametypes.map((mode) => (
                          <Radio key={mode.id} value={mode.id} disabled={busy} className="mw2-mode-card">
                            <span className="mw2-mode-body">
                              <strong className="mw2-mode-name">{mode.label}</strong>
                              <span className="mw2-mode-desc">
                                {GAMETYPE_DESCRIPTIONS[mode.id] || 'Classic multiplayer match rules.'}
                              </span>
                            </span>
                          </Radio>
                        ))}
                      </RadioGroup>
                    </section>

                    <section className="mw2-section" aria-label="Map">
                      <div className="mw2-section-head">
                        <div className="mw2-section-title">
                          <span className="mw2-step-num" aria-hidden="true">02</span>
                          <h3>Map</h3>
                        </div>
                        <div className="mw2-filter-bar" role="group" aria-label="Filter maps">
                          {MAP_FILTERS.map((filter) => (
                            <button
                              key={filter.id}
                              type="button"
                              className="mw2-filter-pill"
                              aria-pressed={mapFilter === filter.id}
                              onClick={() => setMapFilter(filter.id)}
                            >
                              {filter.id === 'all' ? `All (${enrichedMaps.length})` : filter.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <RadioGroup
                        className="mw2-maps"
                        aria-label="Map"
                        value={settings.map}
                        disabled={busy}
                        onValueChange={(map) => change({ map })}
                      >
                        {filteredMaps.map((m) => (
                          <Radio
                            key={m.id}
                            value={m.id}
                            disabled={busy}
                            className="mw2-map-card"
                            data-biome={m.biome}
                          >
                            <span className="mw2-map-body">
                              <span className="mw2-map-top">
                                <strong className="mw2-map-name">{m.label}</strong>
                                <span className="mw2-map-size">{m.size}</span>
                              </span>
                              <span className="mw2-map-sub">{m.subtitle}</span>
                            </span>
                          </Radio>
                        ))}
                      </RadioGroup>
                    </section>

                    <section className="mw2-section" aria-label="Bots and split-screen">
                      <div className="mw2-section-head">
                        <div className="mw2-section-title">
                          <span className="mw2-step-num" aria-hidden="true">03</span>
                          <h3>Bots & Split-Screen</h3>
                        </div>
                      </div>
                      <div className="mw2-controls-grid">
                        <div className="mw2-control-row">
                          <span className="mw2-control-label">AI Bots</span>
                          <SegmentedControl
                            className="mw2-seg"
                            aria-label="AI Bots"
                            value={String(settings.bots)}
                            disabled={busy}
                            onValueChange={(next) => { if (next !== '') change({ bots: Number(next) }); }}
                          >
                            {botOptions.map((count) => (
                              <SegmentedControlItem key={count} value={String(count)} disabled={busy}>
                                {count === 0 ? 'None' : String(count)}
                              </SegmentedControlItem>
                            ))}
                          </SegmentedControl>
                          <p className="mw2-control-help">
                            Fill the lobby with AI opponents, or pick None for friends-only.
                          </p>
                        </div>

                        <div className="mw2-control-row" data-disabled={settings.bots === 0 ? 'true' : undefined}>
                          <span className="mw2-control-label">Bot Skill</span>
                          <SegmentedControl
                            className="mw2-seg"
                            aria-label="Bot Skill"
                            value={settings.bot_difficulty}
                            disabled={busy || settings.bots === 0}
                            onValueChange={(next) => { if (next) change({ bot_difficulty: next }); }}
                          >
                            {rules.bot_difficulties.map((diff) => (
                              <SegmentedControlItem
                                key={diff.id}
                                value={diff.id}
                                disabled={busy || settings.bots === 0}
                              >
                                {diff.label}
                              </SegmentedControlItem>
                            ))}
                          </SegmentedControl>
                          {settings.bots === 0 && (
                            <p className="mw2-control-help">Turn on AI bots above to pick their skill level.</p>
                          )}
                        </div>

                        <SplitScreenPicker
                          localPlayers={localPlayers}
                          maxLocalPlayers={maxLocalPlayers}
                          busy={busy}
                          padsConnected={padsConnected}
                          pads={pads}
                          onChange={setLocalPlayers}
                        />
                      </div>
                    </section>
                  </>
                ) : (
                  <section className="mw2-section" aria-label="Split-screen">
                    <div className="mw2-section-head">
                      <div className="mw2-section-title">
                        <span className="mw2-step-num" aria-hidden="true">01</span>
                        <h3>Split-Screen</h3>
                      </div>
                    </div>
                    <SplitScreenPicker
                      localPlayers={localPlayers}
                      maxLocalPlayers={maxLocalPlayers}
                      busy={busy}
                      padsConnected={padsConnected}
                      pads={pads}
                      onChange={setLocalPlayers}
                    />
                  </section>
                )}
              </div>

              <aside className="mw2-sidebar">
                <section className="mw2-friends-card" aria-label="Play with Friends">
                  <h2>
                    Play with Friends
                    {room && ` · ${room.total_human_players ?? room.member_count}/${room.max_players}`}
                  </h2>
                  {room ? (
                    <ul className="halo-roster">
                      {room.members.map((m) => (
                        <li key={m.user_id}>
                          <span className="halo-roster-name">{m.name}</span>
                          <div className="halo-lobby-actions">
                            {m.is_host && <span className="halo-tag host">Host</span>}
                            {m.local_players > 1 && <span className="halo-tag">{m.local_players}P Split</span>}
                            {m.connected != null && (
                              <span className={`halo-tag ${m.connected ? 'ready' : ''}`}>
                                {m.connected ? 'In game' : 'Lobby'}
                              </span>
                            )}
                            {room.is_host && !m.is_host && (
                              <>
                                <button type="button" className="halo-btn" onClick={() => kick(m.user_id, false)} disabled={busy}>
                                  Kick
                                </button>
                                <button type="button" className="halo-btn halo-btn-danger" onClick={() => kick(m.user_id, true)} disabled={busy}>
                                  Ban
                                </button>
                              </>
                            )}
                          </div>
                        </li>
                      ))}
                      {settings.bots > 0 && (
                        <li>
                          <span className="halo-roster-name">
                            + {settings.bots} {selectedDifficultyLabel} {settings.bots === 1 ? 'bot' : 'bots'}
                          </span>
                        </li>
                      )}
                    </ul>
                  ) : (
                    <p>Playing solo right now. Share an invite link so friends drop straight into your match.</p>
                  )}

                  <div className="halo-lobby-actions">
                    <button
                      type="button"
                      className="halo-btn halo-btn-gold"
                      onClick={invite}
                      disabled={busy || (!room && !meta)}
                    >
                      {room ? 'Copy Invite Link' : 'Invite Friends'}
                    </button>
                    {room && (
                      <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                        {room.is_host ? 'Close room' : 'Leave room'}
                      </button>
                    )}
                  </div>

                  {padsConnected && (
                    <div className="mw2-pad-list" role="status">
                      {pads.map((pad) => (
                        <span key={pad.slot} className="mw2-pad-badge">P{pad.slot} · {pad.name}</span>
                      ))}
                    </div>
                  )}

                  {!room && (
                    <OpenRooms
                      base="/arcade/mw2"
                      disabled={busy}
                      rooms={rooms}
                      describe={(r) => `${r.settings.map_label} · ${r.settings.gametype_label}`}
                      onJoinCode={(id) => navigate(`/arcade/mw2/${encodeURIComponent(id)}`)}
                    />
                  )}
                </section>
              </aside>
            </TabsPanel>

            <TabsPanel value="controls" className="mw2-single-panel">
              <ControlsPanel mouse={mouse} keys={KEYS}>
                <p>Press <kbd>F9</kbd> inside the game to open the quick overlay for audio, FPS, and room status.</p>
              </ControlsPanel>
            </TabsPanel>

            <TabsPanel value="desktop" className="mw2-single-panel">
              <section className="halo-card" aria-label="Windows PC App">
                <h2>Windows PC App (mw2mp.exe)</h2>
                <p>
                  Want native Windows performance? Launch <code>mw2mp.exe</code> with this command to join the exact
                  same rooms as friends playing in the browser.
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
                  <li>Optional: place Bot Warfare under <strong>mods\bot_warfare\</strong> for AI bots.</li>
                </ol>
              </section>
            </TabsPanel>
          </Tabs>
        )}
        {session && (
          <p className="cod-foot">
            Everyone plays from their own copy of Modern Warfare 2 in Cozy Fridge or on disk. Cozy Commons does not host
            any Call of Duty files.
          </p>
        )}
      </div>
    </main>
  );
}

export default perArcadeAccount(Mw2Lobby);
