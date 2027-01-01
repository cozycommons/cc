import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { useSupabase } from '../contexts/SupabaseContext';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { useArcadeLoad } from '../perf/useArcadeLoad.jsx';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import { getUrl } from '../api';
import {
  KICKED, MAP_SETTLE_MS, OpenRooms, PartyPanel, Pick, ROOM_LOST, RankBar, Tiles, botOptions, copyText, guestNote,
  hostRoom, loadMatch, pollRoom, saveMatch, useArcadeRequest, useMouse, useOnReturn, usePageTitle, useSavedGame,
} from './codLobby.jsx';
import { useCouchGamepads } from './useCouchGamepads.js';
import { withMouse } from './mouse.js';
import Bo1Controls from './Bo1Controls.jsx';
import Bo1Challenges from './Bo1Challenges.jsx';
import Bo1Loadouts from './Bo1Loadouts.jsx';
import Bo1Prestige, { keepCopy } from './Bo1Prestige.jsx';
import { canPrestige, points, rankOf, readProgress, withProgress, xpToPrestige } from '../../../backend/arcade/bo1_web/progress.mjs';
import Bo1ZombiesOptions from './Bo1ZombiesOptions.jsx';
import { withControls } from '../../../backend/arcade/bo1_web/controls.mjs';
import { appendRulesParam, checkpointRound, loadZombiesRules, saveZombiesRules } from '../../../backend/arcade/bo1_web/zombies-options.mjs';
import { readSoloRun } from '../../../backend/arcade/bo1_web/match.mjs';
import { canGetFiles, readWantsFiles, saveWantsFiles, useBo1Files, useShareFiles } from './bo1Files.js';
import { knowsMap } from '../../../backend/arcade/bo1_web/parts.mjs';
import './halo-lobby.css';
import './cod-lobby.css';
import theater from './assets/bo1-map-theater.webp';
import pentagon from './assets/bo1-map-pentagon.webp';
import arena from './assets/bo1-map-arena.webp';
import './bo1-lobby.css';

const MATCH_KEY = 'arcade.bo1.match';
const LEAVE_MS = 5000;
const LOCAL_PLAYERS = [
  { id: 1, label: '1P (Just me)' },
  { id: 2, label: '2P split-screen' },
  { id: 3, label: '3P split-screen' },
  { id: 4, label: '4P split-screen' },
];

const DEFAULT_META = {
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
};

const DEFAULT_MP_BOTS = 9;
const DEFAULT_DRAFT = { mode: 'zm', map: 'zombie_theater', gametype: 'zclassic' };
const DEFAULT_BOT_DIFFICULTY = 'normal';
const SOLO_RUN_KEY = 'cozy-bo1-solo-run';
// 0 bots is supported for human-only MP rooms; solo/unset MP still defaults to DEFAULT_MP_BOTS.
const botsOf = (settings) => {
  if (settings.mode !== 'mp') return 0;
  const raw = settings.bots;
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : DEFAULT_MP_BOTS;
};

function modeInfo(meta, modeId) {
  return meta.modes.find((m) => m.id === modeId) || meta.modes[0];
}

function mapsForMode(meta, modeId) {
  return meta.maps.filter((m) => m.mode === modeId);
}

function gametypesForMap(meta, mapId) {
  const entry = meta.maps.find((m) => m.id === mapId);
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
  const rawBots = modeChanged && patch.bots === undefined ? DEFAULT_MP_BOTS : botsOf({ mode: 'mp', bots: next.bots });
  return {
    ...snapped,
    bots: Math.max(0, Math.min(meta.max_bots, rawBots)),
    bot_difficulty: next.bot_difficulty || DEFAULT_BOT_DIFFICULTY,
  };
}

const playerCountOptions = (cap) => Array.from({ length: cap - 1 }, (_, i) => ({ id: i + 2, label: `${i + 2} players` }));

function playsFrom(gameUrl, api) {
  try {
    return new URL(gameUrl, api).origin === new URL(api).origin;
  } catch {
    return false;
  }
}

export function buildBo1LaunchUrl(baseUrl, { roomCode, wsUrl, mode, settings = null, isHost = false, classes = false, prestige = null, players = 1, localPlayers = 1, friends = false, skipIntro = false, rules = [], resume = false, name = '', fridge = null, profileToken = '', apiOrigin = '' }) {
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
    target.searchParams.set('match', prestige ? 'prestige' : classes ? 'classes' : isHost ? 'host' : 'join');
    if (prestige) for (const [name, value] of Object.entries(prestige)) target.searchParams.set(name, String(value));
    target.searchParams.set('map', settings.map);
    target.searchParams.set('players', String(players));
    const local = Math.max(1, Math.min(4, Math.trunc(Number(localPlayers)) || 1));
    if (local > 1) {
      target.searchParams.set('local_players', String(local));
      target.searchParams.set('splitscreen', '1');
    }
    if (friends) target.searchParams.set('friends', '1');
    if (skipIntro) target.searchParams.set('skip_intro', '1');
    if (mode === 'zm' && isHost) appendRulesParam(target.searchParams, rules, settings.map);
    if (mode === 'zm' && isHost && resume && !friends && local === 1 && !rules.length) target.searchParams.set('resume', '1');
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
      <span className="halo-dot cod-dot" aria-hidden="true" />
      Black Ops is not in your Cozy Fridge, so you cannot play it yet. It needs the files of your own Xbox 360 copy and
      title update 11.
    </p>
  );
}

function MatchFields({ meta, settings, bestRounds, disabled, onChange, rules, onRules }) {
  const change = (patch) => onChange(snapSettings(meta, settings, patch));
  const gametypes = meta.gametypes;
  const maps = mapsForMode(meta, settings.mode);
  return (
    <>
      {maps.length > 0 ? (
        <div className="bo1-maps">
          <Tiles
            label="Map"
            value={settings.map}
            options={maps.map((map) => ({ ...map, note: bestRounds[map.id] && `Best round ${bestRounds[map.id]}` }))}
            disabled={disabled}
            onChange={(map) => change({ map })}
          />
          {settings.mode === 'zm' && <MapCard map={settings.map} label={maps.find((map) => map.id === settings.map)?.label} best={bestRounds[settings.map]} />}
        </div>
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
            options={botOptions(meta.max_bots)}
            disabled={disabled}
            onChange={(bots) => change({ bots: Number(bots) })}
          />
          <Pick
            label="Bot difficulty"
            value={settings.bot_difficulty || DEFAULT_BOT_DIFFICULTY}
            options={meta.bot_difficulties}
            disabled={disabled}
            onChange={(bot_difficulty) => change({ bot_difficulty })}
          />
        </div>
      )}
      {settings.mode === 'zm' && rules && (
        <Bo1ZombiesOptions map={settings.map} value={rules} disabled={disabled} onChange={onRules} />
      )}
    </>
  );
}

const MAP_NOTES = {
  zombie_theater: 'An old German theater full of the undead. Turn on the power and find the way back to the lobby.',
  zombie_pentagon: 'The Pentagon has fallen. Fight from the offices down to the labs, and watch out for the thief.',
  zombietron: 'Twin sticks, seen from above. Clear each arena and pick up everything that glows.',
};

const MAP_PICTURES = { zombie_theater: theater, zombie_pentagon: pentagon, zombietron: arena };

function MapCard({ map, label, best }) {
  return (
    <div className="bo1-map">
      <h3>{label}</h3>
      <div className="bo1-picture">
        {MAP_PICTURES[map] && <img src={MAP_PICTURES[map]} alt="" />}
        <p className="bo1-best">{best ? <><b>{best}</b><span>Your best round</span></> : <span>No round saved yet</span>}</p>
      </div>
      {MAP_NOTES[map] && <p>{MAP_NOTES[map]}</p>}
    </div>
  );
}

function RankSummary({ bytes }) {
  const { level, prestige, fraction, left, next, points: balance } = rankOf(bytes);
  const more = bytes ? xpToPrestige(bytes) : null;
  const last = more ? `${more.toLocaleString('en-US')} XP to Prestige ${prestige + 1}` : 'Every level is unlocked';
  const unlocks = next ? `Level ${next.level} unlocks ${next.labels.join(' and ')}` : last;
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

function MapFiles({ room, settings, mapLabel, userId, files, onWant }) {
  const { percent } = files;
  const mapId = room ? room.settings.map : settings.map;
  const map = room ? room.settings.map_label : (mapLabel || settings.map);
  const whole = knowsMap(mapId);
  const behind = room ? room.members.filter((m) => m.user_id !== userId && !m.connected && m.files != null && m.files < 100) : [];
  return (
    <>
      {room?.is_host && behind.map((m) => (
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
      {files.offered && !files.on && (
        <div className="halo-lobby-actions">
          <button type="button" className="halo-btn" onClick={() => onWant(true)}>Get maps ready while I wait</button>
          <span>300 to 600 MB for each map. Play loads much faster after it.</span>
        </div>
      )}
      {files.full && <p>This browser has no room to get {map} ready. You can still press Play.</p>}
      {files.on && (
        <div className="halo-lobby-actions">
          <button type="button" className="halo-btn" onClick={() => onWant(false)}>Stop getting maps ready</button>
        </div>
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

function Bo1Lobby({
  session,
  navigateTo = (url) => window.location.assign(url),
}) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const request = useArcadeRequest(supabase, 'Black Ops 1');
  const mouse = useMouse(request, session, 'bo1');
  const { begin: beginLoad, stamp } = useArcadeLoad(session, 'shooter');
  const [saved, updateSaved, savedFailed, reloadSaved] = useSavedGame(request, 'web-profiles/bo1', session);
  const [backups, setBackups] = useState([]);
  const [soloFridgeToken, setSoloFridgeToken] = useState('');
  const bestRounds = useBestRounds(request, session);
  const lastSettings = useRef(null);
  const warmedRef = useRef('');
  const rootRef = useRef(null);
  const sentPlayersRef = useRef(null);
  const [liveMeta, setMeta] = useState(null);
  const [rooms, setRooms] = useState([]);
  const [fridgeStatus, setFridgeStatus] = useState(null);
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [rejoins, setRejoins] = useState(0);
  const stopPollingRef = useRef(() => null);
  const [draft, setDraft] = useState(() => loadMatch(MATCH_KEY));
  const [zombiesRules, setZombiesRules] = useState(loadZombiesRules);
  const [localPlayers, setLocalPlayers] = useState(1);
  const [tab, setTab] = useState('play');
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState('');
  const [linkError, setLinkError] = useState('');
  const [toast, setToast] = useState('');
  usePageTitle('Black Ops');

  const meta = { ...DEFAULT_META, ...liveMeta };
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
      if (status?.reason?.endsWith('unavailable')) id = setTimeout(check, 10000);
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
    setRoomProblem({ closed: err.status === 404, code: err.code, message: err.message });
  }, []);

  // Signing in hands out a new session object whenever the player comes back to this tab. The room stays on screen.
  const userId = session?.user.id;
  useEffect(() => {
    setRoom(null);
    setRoomProblem(null);
    if (!userId || !code) return undefined;
    const stop = pollRoom(async (polling) => {
      try {
        const state = await request(`bo1/rooms/${encodeURIComponent(code)}`);
        if (polling.stopped) return;
        lastSettings.current = state.settings;
        setRoom(state);
        setLinkError('');
      } catch (err) {
        if (polling.stopped) return;
        if (ROOM_LOST.has(err.status)) {
          polling.stop();
          loseRoom(err);
        } else {
          setLinkError(err.message);
        }
      }
    });
    stopPollingRef.current = stop;
    return () => { stop(); };
  }, [userId, code, request, loseRoom, rejoins]);

  const me = room?.members.find((m) => m.user_id === session?.user.id);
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
        const next = await request(`bo1/rooms/${encodeURIComponent(joinedCode)}/ready`, 'POST', { local_players: localPlayers });
        if (sentPlayersRef.current !== sent) return;
        setRoom((prev) => (prev?.code === joinedCode
          ? { ...prev, members: next.members, total_human_players: next.total_human_players }
          : prev));
      } catch (err) {
        if (sentPlayersRef.current !== sent) return;
        sent.count = readReservedPlayers();
        setLocalPlayers(sent.count);
        setError(err.message);
      }
    });
  }, [joinedCode, localPlayers, request]);

  const clientUrl = (mode) => meta.client_urls?.[mode] || meta.client_url;
  const noWebGpu = typeof navigator !== 'undefined' && !navigator.gpu;
  const [wantsFiles, setWantsFiles] = useState(readWantsFiles);
  const soloMpFilesEligible = Boolean(
    session && !room && settings.mode === 'mp' && fridgeReady && !noWebGpu && !launching
    && playsFrom(clientUrl('mp'), api) && canGetFiles(),
  );
  useEffect(() => {
    if (!session) setSoloFridgeToken('');
  }, [session]);
  useEffect(() => {
    if (!soloMpFilesEligible || !wantsFiles || soloFridgeToken) return undefined;
    let cancelled = false;
    request('bo1/fridge/token', 'POST')
      .then((res) => { if (!cancelled && res?.token) setSoloFridgeToken(res.token); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [soloMpFilesEligible, wantsFiles, soloFridgeToken, request]);

  const files = useBo1Files({
    api,
    wants: wantsFiles,
    enabled: fridgeReady && !noWebGpu && !launching && playsFrom(clientUrl(settings.mode), api) && (room ? Boolean(me && !me.connected) : settings.mode === 'mp'),
    token: room?.fridge?.token || (!room && settings.mode === 'mp' ? soloFridgeToken : ''),
    hasToken: Boolean(room?.fridge?.token || (!room && settings.mode === 'mp')),
    mode: settings.mode,
    map: settings.map,
  });
  useShareFiles({ request, room, userId: session?.user.id, percent: wantsFiles ? files.percent : null });

  const loadBackups = useCallback(async (isCancelled = () => false) => {
    if (!session || settings.mode !== 'mp' || !liveMeta?.prestige) {
      if (!isCancelled()) setBackups([]);
      return;
    }
    try {
      const res = await request('web-profiles/bo1/backups');
      if (!isCancelled()) setBackups(Array.isArray(res?.backups) ? res.backups : []);
    } catch {
      if (!isCancelled()) setBackups([]);
    }
  }, [session, settings.mode, liveMeta?.prestige, request]);
  useEffect(() => {
    let cancelled = false;
    loadBackups(() => cancelled);
    return () => { cancelled = true; };
  }, [loadBackups]);

  const [, setSoloRunTick] = useState(0);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') setSoloRunTick((n) => n + 1);
    };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, []);

  const soloResumeRound = (!room && settings.mode === 'zm' && localPlayers === 1 && zombiesRules.length === 0)
    ? checkpointRound(readSoloRun(typeof localStorage !== 'undefined' ? localStorage : null, settings.map), settings.map)
    : 0;

  const discardSoloRun = () => {
    try { localStorage.removeItem(`${SOLO_RUN_KEY}:${settings.map}`); } catch { /* private mode */ }
    setSoloRunTick((n) => n + 1);
    setToast('Saved solo run discarded.');
  };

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
    const keep = (choice) => ({ ...choice, max_players: undefined });
    const byMode = { ...draft?.byMode, [settings.mode]: keep(settings), [next.mode]: keep(next) };
    const remembered = { ...byMode[next.mode], byMode };
    saveMatch(MATCH_KEY, remembered);
    setDraft(remembered);
    if (!room) return;
    run(async () => {
      const updated = await request(roomPath(room.code), 'PATCH', next);
      setRoom((prev) => ({ ...prev, ...updated }));
    });
  }

  const openRoom = async (wanted, ask = request) => (
    room
      ? room.code
      : (await hostRoom(ask, 'bo1', localPlayers > 1 ? { ...wanted, local_players: localPlayers } : wanted)).code
  );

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

  const rejoin = () => run(async () => {
    await request(roomPath(code, '/join'), 'POST');
    setRejoins((n) => n + 1);
  });

  const leaveRoom = () => run(async () => {
    await stopPollingRef.current();
    await request(roomPath(room.code, room.is_host ? '/close' : '/leave'), 'POST').catch(() => {});
    navigate('/arcade/bo1');
  });

  // The game keeps its own copy while it runs, and stops saving once the account copy changes under it.
  async function gameIsOpen() {
    const { rooms: open = [] } = await request('bo1/rooms');
    return open.some(({ members = [] }) => members.some((m) => m.user_id === session.user.id && m.connected));
  }

  async function needsClosedGame() {
    if (await gameIsOpen()) throw new Error('Black Ops is open in another tab or device. Close it first, or that match will not save.');
  }

  const editLoadout = (edit) => run(async () => {
    await needsClosedGame();
    await updateSaved((files) => {
      const latest = readProgress(files);
      if (!latest) throw new Error('Your saved classes could not be read. Play a match, then try again.');
      return withProgress(files, edit(latest));
    });
  });

  const enterPrestige = () => run(async () => {
    await needsClosedGame();
    const { rev, files } = await request('web-profiles/bo1');
    const latest = readProgress(files);
    const from = rankOf(latest).prestige;
    if (!canPrestige(latest) || from !== rankOf(progress).prestige) throw new Error('Your rank changed. Reload this page and try again.');
    await keepCopy(request, files, from);
    await play({ prestige: { from, rev } });
  });

  const restoreBackup = (slot) => run(async () => {
    await needsClosedGame();
    await request(`web-profiles/bo1/backups/${encodeURIComponent(slot)}/restore`, 'POST', saved?.rev != null ? { base_rev: saved.rev } : {});
    await reloadSaved().catch(() => {});
    await loadBackups();
    setToast('Restored your rank from backup.');
  });

  async function play({ classes = false, prestige = null, resume = false } = {}) {
    setError(''); setToast('');
    setLaunching(true);
    const load = beginLoad('bo1');
    const ask = (path, method, body) => request(path, method, body, load.nextId());
    try {
      const warm = (mode, map) => {
        const key = `${mode}:${map}`;
        if (!fridgeReady || !mode || !map || warmedRef.current === key) return;
        warmedRef.current = key;
        ask('bo1/fridge/warm', 'POST', { mode, map }).catch(() => {
          if (warmedRef.current === key) warmedRef.current = '';
        });
      };
      const profilePromise = ask('web-profiles/bo1/token', 'POST').catch(() => null);
      warm(settings?.mode, settings?.map);
      const id = await openRoom(settings, ask);
      const [current, profile] = await Promise.all([
        ask(roomPath(id)),
        profilePromise,
      ]);
      if (prestige && (!profile?.token || current.settings.mode !== 'mp')) throw new Error('Prestige could not start, so nothing was reset. Try again.');
      const alone = !room && current.settings.mode === 'zm' && !(current.members?.length > 1);
      const totalPlayers = Math.max(current.total_human_players || current.members?.length || 1, localPlayers);
      const target = buildBo1LaunchUrl(clientUrl(current.settings.mode), {
        roomCode: current.code,
        wsUrl: current.relay?.url,
        mode: current.settings.mode,
        settings: current.settings,
        isHost: current.is_host,
        classes,
        prestige,
        players: totalPlayers,
        localPlayers,
        friends: Boolean(room) && current.settings.mode === 'zm',
        skipIntro: alone && Boolean(bestRounds[current.settings.map]),
        rules: alone ? zombiesRules : [],
        resume: alone && localPlayers === 1 && zombiesRules.length === 0 && (resume || soloResumeRound === 0),
        name: current.members?.find((m) => m.user_id === session?.user?.id)?.name || '',
        fridge: current.fridge || null,
        profileToken: profile?.token || '',
        apiOrigin: api,
      });
      if (!target) throw new Error('Black Ops has no game address right now. Try again later.');
      warm(current.settings.mode, current.settings.map);
      const ready = [ask(roomPath(id, '/launch'), 'POST').catch(() => {})];
      if (current.is_host && !classes && !prestige) ready.push(ask(roomPath(id, `/start${alone ? '?alone=1' : ''}`), 'POST').catch(() => {}));
      await Promise.all(ready);
      load.session();
      load.left();
      rememberGame('bo1');
      navigateTo(withControls(withMouse(target, 'bo1')));
      setLeaving(true);
    } catch (err) {
      setLaunching(false);
      if (room && ROOM_LOST.has(err.status)) loseRoom(err);
      else {
        load.fail(err);
        setError(err.message);
      }
    }
  }

  const modeMaps = mapsForMode(meta, settings.mode);
  const noGame = fridgeStatus?.reason === 'no_bo1_library';
  const soloBlocked = Boolean(room?.alone && !room.is_host);
  const modeLocked = !canEdit || busy || launching;
  function openTab(next) {
    if (next !== 'mp' && next !== 'zm') { setTab(next); return; }
    setTab('play');
    if (next !== settings.mode && !modeLocked) change(snapSettings(meta, settings, { ...draft?.byMode?.[next], mode: next }));
  }
  const cannotPlay = busy || launching || !liveMeta || noGame || soloBlocked || (!room && modeMaps.length === 0);
  const { pads, count: padCount, anyConnected: padsConnected, confirmingBack } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: () => { if (!cannotPlay && !roomProblem && (!code || room)) play(); },
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? '/arcade/bo1' : '/arcade'); },
  });
  const otherRoomPlayers = room
    ? room.members.filter((m) => m.user_id !== session?.user?.id).reduce((sum, m) => sum + (m.local_players || 1), 0)
    : 0;
  const maxLocalPlayers = Math.max(1, Math.min(4, (room ? room.max_players : settings.max_players || 4) - otherRoomPlayers));
  const localPlayerOptions = LOCAL_PLAYERS.filter((opt) => opt.id <= maxLocalPlayers || opt.id === localPlayers);

  return (
    <main className="halo-lobby-page cod-lobby-page bo1-lobby-page" ref={rootRef} data-mode={settings.mode}>
      <div className="bo1-room" aria-hidden="true" />
      <LobbyBar title="Black Ops" />

      <div className="halo-lobby-wrap">
        <header className={session === null ? 'bo1-title' : 'bo1-title bo1-title-hidden'}>
          <p>Call of Duty</p>
          <h1>Black Ops</h1>
        </header>

        {(error || linkError) && <div className="halo-error" role="alert">{error || linkError}{stamp(error)}</div>}
        {confirmingBack && <p className="halo-toast" role="status">Press B again to {room?.is_host ? 'close' : 'leave'} this room.</p>}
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
              {roomProblem.code === KICKED && <button type="button" className="halo-btn" onClick={rejoin} disabled={busy}>Join again</button>}
              <Link to="/arcade/bo1" className="halo-btn">Back to Black Ops</Link>
            </div>
          </section>
        ) : code && !room ? (
          <section className="halo-card">
            <p>Joining room <code>{code}</code>…</p>
            <Link to="/arcade/bo1" className="halo-btn">Back to Black Ops</Link>
          </section>
        ) : (
          <Tabs value={tab === 'play' ? settings.mode : tab} onValueChange={openTab} activation="manual" orientation="vertical" className="bo1-menu">
            <div className="bo1-tv">
              <TabsList aria-label="Black Ops">
                <TabsTab value="zm" disabled={modeLocked && settings.mode !== 'zm'}>Zombies</TabsTab>
                <TabsTab value="mp" disabled={modeLocked && settings.mode !== 'mp'}>Multiplayer</TabsTab>
                <TabsTab value="loadouts">Loadouts</TabsTab>
                <TabsTab value="challenges">Challenges</TabsTab>
                <TabsTab value="controls">Controls</TabsTab>
              </TabsList>
            </div>

            <TabsPanel value={settings.mode} className="bo1-panel">
              <section className="halo-card" aria-label="Match">
                <h2>{canEdit ? 'Map select' : 'Lobby'}</h2>
                {settings.mode === 'mp' && saved && <RankSummary bytes={progress} />}
                {settings.mode === 'mp' && liveMeta?.prestige && (
                  <Bo1Prestige bytes={progress} backups={backups} disabled={busy || cannotPlay} onEnter={enterPrestige} onRestore={restoreBackup} />
                )}
                {canEdit ? (
                  <MatchFields
                    meta={meta}
                    settings={settings}
                    bestRounds={bestRounds}
                    disabled={busy || launching}
                    onChange={change}
                    rules={room ? null : zombiesRules}
                    onRules={(next) => setZombiesRules(saveZombiesRules(next))}
                  />
                ) : (
                  <>
                    <h3>{settings.map_label} · {settings.gametype_label}</h3>
                    {!room.alone && <p>{guestNote(room)}</p>}
                  </>
                )}
                <div className="cod-picks">
                  <Pick
                    label="Local players"
                    value={localPlayers}
                    options={localPlayerOptions}
                    disabled={busy || launching}
                    onChange={(n) => setLocalPlayers(Number(n))}
                  />
                </div>
                {padsConnected && (
                  <p>
                    {padCount === 1 ? '1 controller detected' : `${padCount} controllers detected`}
                    {`: ${pads.map((pad) => `P${pad.slot} · ${pad.name}`).join(', ')}`}
                  </p>
                )}
                {soloResumeRound > 0 && (
                  <div className="halo-lobby-actions" role="group" aria-label="Resume solo Zombies">
                    <button type="button" className="halo-btn halo-btn-primary" onClick={() => play({ resume: true })} disabled={cannotPlay}>
                      {launching ? 'Opening Black Ops…' : `Resume round ${soloResumeRound}`}
                    </button>
                    <button type="button" className="halo-btn" data-agent-confirm onClick={discardSoloRun} disabled={busy || launching}>
                      Discard saved run
                    </button>
                  </div>
                )}
                <button type="button" className="halo-btn halo-btn-primary cod-play" onClick={() => play()} disabled={cannotPlay}>
                  {launching ? 'Opening Black Ops…' : `Play ${gameName}`}
                </button>
                {noWebGpu && (
                  <p className="cod-warn">
                    This browser cannot run Black Ops because WebGPU is unavailable. Try Chrome or Edge on a computer.
                  </p>
                )}
                {(room || settings.mode === 'mp') && (
                  <MapFiles
                    room={room}
                    settings={settings}
                    mapLabel={modeMaps.find((m) => m.id === settings.map)?.label || settings.map}
                    userId={session.user.id}
                    files={files}
                    onWant={(wants) => setWantsFiles(saveWantsFiles(wants))}
                  />
                )}
                {settings.mode === 'mp'
                  ? <p>Goes straight into the match. The next one starts 30 seconds after it ends.</p>
                  : <ZombiesNote room={room} />}
                <GameFiles fridgeStatus={fridgeStatus} />
              </section>
            </TabsPanel>

            <TabsPanel value="loadouts" className="halo-grid cod-loadouts bo1-panel">
              {saved ? (
                <Bo1Loadouts bytes={progress} busy={busy || launching} onEdit={editLoadout}>
                  {settings.mode === 'mp' && (
                    <>
                      <p>Draw your emblem and set your clan tag in the game’s own editor.</p>
                      <button type="button" className="halo-btn" onClick={() => play({ classes: true })} disabled={cannotPlay}>
                        {launching ? 'Opening Black Ops…' : 'Open the game’s editor'}
                      </button>
                    </>
                  )}
                </Bo1Loadouts>
              ) : <section className="halo-card"><p>{savedFailed ? 'Could not load your classes right now.' : 'Loading your classes…'}</p></section>}
            </TabsPanel>

            <TabsPanel value="challenges" className="bo1-panel">
              {saved ? <Bo1Challenges bytes={progress} /> : <section className="halo-card"><p>{savedFailed ? 'Could not load your challenges right now.' : 'Loading your challenges…'}</p></section>}
            </TabsPanel>

            <TabsPanel value="controls" className="bo1-panel"><Bo1Controls mouse={mouse} /></TabsPanel>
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
                  <summary>Room details</summary>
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
                </details>
              )}
            </PartyPanel>
          </Tabs>
        )}
        {session && <p className="cod-foot">Cozy Commons does not host any Call of Duty files. The game runs from your own copy.</p>}
      </div>
    </main>
  );
}

export default perArcadeAccount(Bo1Lobby);
