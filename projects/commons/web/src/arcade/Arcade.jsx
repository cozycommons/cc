import React, {useEffect, useRef, useState} from 'react';
import {useLocation, useNavigate, useSearchParams} from 'react-router-dom';
import {ArcadeLink as Link, PackagePreview, usePreviewDigest} from './PackagePreview.jsx';
import {House, Moon, Settings, Sun} from 'lucide-react';
import {registerPageAgent} from '@/components/ui/agent';
import {useSupabase} from '../contexts/SupabaseContext';
import {useCommonsIdentity} from '../components/commonsIdentity.js';
import {ArcadeAccount, SignInGate} from './ArcadeSignIn.jsx';
import {getUrl} from '../api';
import {followSession} from '../auth/sessionSync.js';
import {openWaitingTab} from '../newTab';
import {playerBase, webBundleHash, webBundleQuery} from './playerOrigin';
import Controls, {BOXHEAD_PRESETS, BOXHEAD_ZW_PRESETS, BOXHEAD_CLASSIC_PRESETS} from './Controls';
import {CoopGuest, CoopHost, createWorkerCoopRoom, deleteWorkerCoopRoom, requestCoopTicket} from './CoopRoom';
import CoopDrawer from './CoopDrawer';
import PortalLogo from './PortalLogo';
import ArcadeHome from './ArcadeHome';
import ModeLobby from './ModeLobby';
import SeriesPage from './SeriesPage';
import {SERIES, gamesIn, rstrisHubFor} from './games';
import {rememberGame} from './recentGames';
import RunHistory from './RunHistory';
import ArcadeName from './ArcadeName.jsx';
import Leaderboards, {BOARD_MODES} from './Leaderboards';
import TouchControls from './TouchControls';
import {OPPONENTS} from './coach/opponent-roster';
import CoachPanel, {savedRank, saveRank} from './coach/CoachPanel.jsx';
import {createPracticeCoach} from './coach/practice-coach.js';
import {startCoach} from './coach/wasm-coach.js';
import ArcadeSkeleton, {THEME_KEY, savedArcadeTheme} from './ArcadeSkeleton';
import GameCover from './GameCover.jsx';
import GameLoading, {useGameLoading} from './GameLoading.jsx';
import {page} from './reopenPage.js';
import {fetchThroughRestart} from './fetchThroughRestart';
import {readEvidence} from '../perf/forensics.js';
import IncidentStamp from '../perf/IncidentStamp.jsx';
import {useArcadeLoad} from '../perf/useArcadeLoad.jsx';
import {takeGuestCatalog} from './guestCatalog';
import {useCouchGamepads} from './useCouchGamepads.js';
import './arcade.css';

const TetrisDrills = React.lazy(() => import('./coach/TetrisDrills.jsx'));

const TAGLINES = {sprint: 'Clear 40 lines', marathon: 'Survive as the speed rises', battle: 'Knock out the built-in opponent', practice: 'Play your own placements and learn from the costly ones', 'battle-practice': 'Classic solid garbage against a bot'};

const GUEST_SETTINGS = {sound: true};
const SHELL_VIEWS = new Set(['hub', 'sprint', 'marathon', 'battle', 'practice', 'room']);
const XBOX_TITLES = {'halo-ce': 'Halo: Combat Evolved', openbf: 'Star Wars: Battlefront (openbf)', mw2: 'Call of Duty: Modern Warfare 3', bo1: 'Call of Duty: Black Ops (BO1)'};

const CLASSIC_DISPLAY_KEY = 'arcade.classic.display';
const BOXHEAD_GUEST_CONTROLS_KEY = 'arcade.boxhead.controls';
const UPSCALE_OPTIONS = [
  {id: 'crisp', label: 'HD Sharp', title: 'Crisp contrast-sharpened upscale for 640×480 sprites'},
  {id: 'pixel', label: 'Pixel', title: 'Nearest-neighbor crisp pixel upscale'},
  {id: 'smooth', label: 'Smooth', title: 'Maximum Flash vector anti-aliasing'},
  {id: 'perf', label: 'Max FPS', title: 'Lightweight low-detail path for big zombie waves'},
];
const DEFAULT_CLASSIC_DISPLAY = {v: 2, upscale: 'crisp', frameRate: 60, perfHud: false, mouseAssist: false, autoPause: false};
const BOXHEAD_ORDER = SERIES.find(series => series.id === 'boxhead').games;
const BOXHEAD_GAMES = new Set(BOXHEAD_ORDER);
const BOXHEAD_TAB_LABELS = {
  'boxhead-2play': '2Play',
  'boxhead-zombie-wars': 'Zombie Wars',
  'boxhead-more-rooms': 'More Rooms',
  'boxhead-rooms': 'The Rooms',
  'boxhead-halloween': 'Halloween',
};
const BOXHEAD_ACTIONS_BY_GAME = {
  'boxhead-2play': [
    {id: 'up', name: 'Move up', game_key: 'ArrowUp'},
    {id: 'down', name: 'Move down', game_key: 'ArrowDown'},
    {id: 'left', name: 'Move left', game_key: 'ArrowLeft'},
    {id: 'right', name: 'Move right', game_key: 'ArrowRight'},
    {id: 'fire', name: 'Shoot / Use', game_key: 'Slash'},
    {id: 'prev_weapon', name: 'Prev weapon', game_key: 'Comma'},
    {id: 'next_weapon', name: 'Next weapon', game_key: 'Period'},
    {id: 'pause', name: 'Pause', game_key: 'KeyP'},
  ],
  'boxhead-zombie-wars': [
    {id: 'up', name: 'Move up', game_key: 'ArrowUp'},
    {id: 'down', name: 'Move down', game_key: 'ArrowDown'},
    {id: 'left', name: 'Move left', game_key: 'ArrowLeft'},
    {id: 'right', name: 'Move right', game_key: 'ArrowRight'},
    {id: 'fire', name: 'Shoot / Use', game_key: 'Space'},
    {id: 'prev_weapon', name: 'Prev weapon', game_key: 'KeyZ'},
    {id: 'next_weapon', name: 'Next weapon', game_key: 'KeyX'},
    {id: 'pause', name: 'Pause', game_key: 'KeyP'},
  ],
};
const BOXHEAD_CLASSIC_ACTIONS = [
  {id: 'up', name: 'Move up', game_key: 'ArrowUp'},
  {id: 'down', name: 'Move down', game_key: 'ArrowDown'},
  {id: 'left', name: 'Move left', game_key: 'ArrowLeft'},
  {id: 'right', name: 'Move right', game_key: 'ArrowRight'},
  {id: 'fire', name: 'Shoot / Use', game_key: 'Space'},
  {id: 'pause', name: 'Pause', game_key: 'KeyP'},
];
function boxheadActionsFor(id) {
  return BOXHEAD_ACTIONS_BY_GAME[id] || BOXHEAD_CLASSIC_ACTIONS;
}
function boxheadSoloKeysFor(id) {
  if (id === 'boxhead-2play') return {...BOXHEAD_PRESETS.solo.keys};
  if (id === 'boxhead-zombie-wars') return {...BOXHEAD_ZW_PRESETS.solo.keys};
  return {...BOXHEAD_CLASSIC_PRESETS.solo.keys};
}
function boxheadDefaultBindingFor(id) {
  const pad = id === 'boxhead-2play' || id === 'boxhead-zombie-wars'
    ? {up: 12, down: 13, left: 14, right: 15, fire: 0, prev_weapon: 4, next_weapon: 5, pause: 9}
    : {up: 12, down: 13, left: 14, right: 15, fire: 0, pause: 9};
  return {keys: boxheadSoloKeysFor(id), pad};
}

function savedClassicDisplay() {
  try {
    const raw = JSON.parse(localStorage.getItem(CLASSIC_DISPLAY_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      return {
        v: 2,
        upscale: UPSCALE_OPTIONS.some(o => o.id === raw.upscale) ? raw.upscale : DEFAULT_CLASSIC_DISPLAY.upscale,
        frameRate: [0, 60, 100, 120, 144].includes(raw.frameRate) ? raw.frameRate : DEFAULT_CLASSIC_DISPLAY.frameRate,
        perfHud: Boolean(raw.perfHud),
        mouseAssist: raw.v === 2 && raw.mouseAssist === true,
        autoPause: Boolean(raw.autoPause),
      };
    }
  } catch { /* ignore */ }
  return {...DEFAULT_CLASSIC_DISPLAY};
}

function savedGuestBoxheadControls() {
  try {
    const raw = JSON.parse(localStorage.getItem(BOXHEAD_GUEST_CONTROLS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      if (raw.keys && raw.pad) return {'boxhead-2play': raw};
      return raw;
    }
  } catch { /* ignore */ }
  return {};
}

function aspectStyle(aspect) {
  if (!aspect) return undefined;
  const [w, h] = String(aspect).split('/').map(Number);
  if (w > 0 && h > 0) return {'--stage-aspect': aspect, '--stage-ratio': String(w / h)};
  return {'--stage-aspect': aspect};
}

function invertBinding(binding) {
  const keys = {};
  for (const [action, code] of Object.entries(binding?.keys || {})) keys[code] = action;
  const buttons = {};
  for (const [action, button] of Object.entries(binding?.pad || {})) buttons[String(button)] = action;
  return {keys, buttons};
}

export default function Arcade() {
  const {supabase} = useSupabase();
  const [session, setSession] = useState(undefined);
  const owner = useRef(undefined);
  const guest = session === null;
  const signedInId = session?.user.id;
  const [settings, setSettings] = useState(null);
  const {profile: identity} = useCommonsIdentity();
  const photo = session ? identity?.avatar_url : null;
  const [controls, setControls] = useState(null);
  const [handling, setHandling] = useState(null);
  const [runs, setRuns] = useState([]);
  const [error, setError] = useState('');
  const [launch, setLaunch] = useState(null);
  const {begin: beginLoad, stamp, incident} = useArcadeLoad(session);
  const activeLoad = useRef(null);
  const [saved, setSaved] = useState(false);
  const [nameDraft, setNameDraft] = useState(null);
  const [bundle, setBundle] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState('');
  const [coopRoom, setCoopRoom] = useState(null);
  const [creatingCoop, setCreatingCoop] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [finished, setFinished] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [opening, setOpening] = useState(null);
  const [search, setSearch] = useSearchParams();
  const route = useLocation();
  const navigate = useNavigate();
  const signInHref = '/account?next=' + encodeURIComponent(route.pathname + route.search);
  const preview = usePreviewDigest();
  const requestedGame = search.get('game');
  // A challenge link's join code (the frame builds the link as ?game=...&room={code}).
  const joinRoom = search.get('room');
  const listing = bundle ?? (preview ? null : catalog);
  const ready = guest ? Boolean(bundle) : Boolean(session && settings && bundle);
  const modes = listing?.games?.length ? listing.games : listing?.installed ? [{id: 'sprint', title: 'Sprint'}] : [];
  const rstrisHub = rstrisHubFor(modes);
  const defaultGame = modes.find(entry => entry.id === 'sprint') || modes[0];
  // Older packages expose individual modes but cannot launch a shell session.
  const singleSprint = modes.length === 1 && !rstrisHub && defaultGame.id === 'sprint';
  const detail = requestedGame === 'rstris' ? rstrisHub :
    !requestedGame && singleSprint ? defaultGame : modes.find(entry => entry.id === requestedGame);
  const xboxRequest = modes.find(entry => entry.id === requestedGame && entry.kind === 'web_bundle')
    || (Object.hasOwn(XBOX_TITLES, requestedGame || '') ? {id: requestedGame, title: XBOX_TITLES[requestedGame]} : null);
  const current = detail && detail !== rstrisHub ? detail : rstrisHub?.shell ? rstrisHub : defaultGame;
  const game = current?.id ?? 'sprint';
  const coopCode = search.get('coop');
  const invite = detail?.coop && search.get('role') === 'guest' && /^[\w-]{3,40}$/.test(coopCode || '') ? coopCode : null;
  const routeVersion = useRef(0);
  const practice = game === 'practice';
  const battlePractice = game === 'battle-practice';
  const unranked = practice || battlePractice;
  const ephemeral = guest || unranked;
  const [opponent, setOpponent] = useState('sprinter');
  const [opponentActive, setOpponentActive] = useState(false);
  const [coachRank, setCoachRank] = useState(savedRank);
  const [unaided, setUnaided] = useState(false);
  const coach = useRef(null);
  const [coachView, setCoachView] = useState(null);
  const [coachStarted, setCoachStarted] = useState(false);
  const [coachUnavailable, setCoachUnavailable] = useState(false);
  const launchPending = useRef(false);
  const replay = useRef(null);
  const frame = useRef(null);
  const stage = useRef(null);
  const [inputReady, setInputReady] = useState(false);
  // The page, not the game, has keyboard focus: keys would be lost while the run goes on.
  const [away, setAway] = useState(false);
  const isTouchDevice = useRef(Boolean(window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0)).current;
  const isIOS = useRef(Boolean(/iPad|iPhone|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))).current;
  // Rstris Friends uses native swipe/tap gestures on touch devices; keep the D-pad opt-in for shell.
  const [touch, setTouch] = useState(isTouchDevice);
  const [shellPad, setShellPad] = useState(false);
  const [shellPerfHud, setShellPerfHud] = useState(false);
  const shellPerfHudRef = useRef(shellPerfHud);
  shellPerfHudRef.current = shellPerfHud;
  const [haptics, setHaptics] = useState(false);
  const standalone = Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches
    || window.matchMedia?.('(display-mode: fullscreen)').matches
    || navigator.standalone
  );
  const [immersive, setImmersive] = useState(false);
  const [panel, setPanel] = useState(null);
  const [shellView, setShellView] = useState('hub');
  const [theme, setTheme] = useState(savedArcadeTheme);
  const [classicDisplay, setClassicDisplay] = useState(savedClassicDisplay);
  const classicDisplayRef = useRef(classicDisplay);
  classicDisplayRef.current = classicDisplay;
  const [guestBoxhead, setGuestBoxhead] = useState(savedGuestBoxheadControls);
  const guestBoxheadRef = useRef(guestBoxhead);
  guestBoxheadRef.current = guestBoxhead;
  const [padCount, setPadCount] = useState(0);
  const [externalServices, setExternalServices] = useState([]);
  const [launchingExternal, setLaunchingExternal] = useState('');
  const panelButton = useRef(null);
  const panelClose = useRef(null);
  const arcadeRef = useRef(null);

  useEffect(() => registerPageAgent(), []);

  const api = getUrl().replace(/\/$/, '');
  const player = playerBase();
  // The server names the separate player origin when one is configured.
  const frameSource = launch?.frame || api + '/arcade/frame';
  const frameOrigin = new URL(frameSource, location.href).origin;
  const [loading, frameLoaded] = useGameLoading(launch, frame, frameOrigin);
  useEffect(() => {
    if (!launch || loading.stage !== 'stuck') return;
    const {errorClass, evidence, more} = loading;
    activeLoad.current?.fail({errorClass: errorClass || 'stalled'}, (errorClass && more) || 'The game did not open.', evidence);
  }, [launch, loading]);
  const failedLoad = loading.stage === 'stuck' ? incident : null;
  const shell = launch?.game === 'blocks-shell';
  const shellSelection = Boolean(current?.shell);
  const series = SERIES.find(entry => entry.id === requestedGame && gamesIn(entry, modes).length > 0);
  const Portal = detail ? ModeLobby : series ? SeriesPage : ArcadeHome;
  const classicSelection = current?.kind === 'flash' || current?.kind === 'wasm' || current?.kind === 'web_bundle';
  const classicLaunch = launch?.kind === 'flash' || launch?.kind === 'wasm' || launch?.kind === 'web_bundle' || classicSelection;
  const classicCabinet = Boolean(launch && (launch.kind === 'flash' || launch.kind === 'wasm'));
  const boxheadGameId = BOXHEAD_GAMES.has(launch?.game) ? launch.game : null;
  const boxheadCabinet = Boolean(classicCabinet && boxheadGameId);
  const installedBoxhead = BOXHEAD_ORDER.map(id => modes.find(m => m.id === id)).filter(Boolean);
  const switchableGames = [
    ...(rstrisHub?.shell ? [{id: 'rstris', title: 'Tetris Friends'}] : []),
    ...modes.filter(m => m.kind === 'flash' || m.kind === 'wasm'),
  ];
  const coopSupported = Boolean((launch?.coop && launch?.kind !== 'web_bundle') || (current?.coop && current?.kind !== 'web_bundle'));
  const historyPath = shell || shellSelection ? 'runs' : 'runs?game=' + game;

  useEffect(() => {
    const manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = '/arcade.webmanifest';
    document.head.append(manifest);

    // Update the first apple-touch-icon in <head> (iOS reads the first one, ignoring duplicates).
    const existingIcon = document.head.querySelector('link[rel="apple-touch-icon"]');
    const prevIconHref = existingIcon?.getAttribute('href') ?? null;
    let addedIcon = null;
    if (existingIcon) {
      existingIcon.setAttribute('href', '/arcade-icon.png');
    } else {
      addedIcon = document.createElement('link');
      addedIcon.rel = 'apple-touch-icon';
      addedIcon.href = '/arcade-icon.png';
      document.head.append(addedIcon);
    }

    const statusMeta = document.head.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    const prevStatus = statusMeta?.getAttribute('content') ?? null;
    let addedStatus = null;
    if (statusMeta) {
      statusMeta.setAttribute('content', 'black-translucent');
    } else {
      addedStatus = document.createElement('meta');
      addedStatus.name = 'apple-mobile-web-app-status-bar-style';
      addedStatus.content = 'black-translucent';
      document.head.append(addedStatus);
    }

    const titleMeta = document.head.querySelector('meta[name="apple-mobile-web-app-title"]');
    const prevAppTitle = titleMeta?.getAttribute('content') ?? null;
    if (titleMeta) titleMeta.setAttribute('content', 'Cozy Arcade');

    let preconnect = null;
    try {
      const origin = new URL(player, location.href).origin;
      if (origin !== location.origin) {
        preconnect = document.createElement('link');
        preconnect.rel = 'preconnect';
        preconnect.href = origin;
        preconnect.crossOrigin = 'anonymous';
        document.head.append(preconnect);
      }
    } catch { /* ignore invalid origin */ }

    return () => {
      manifest.remove();
      if (preconnect) preconnect.remove();
      if (existingIcon && prevIconHref != null) existingIcon.setAttribute('href', prevIconHref);
      if (addedIcon) addedIcon.remove();
      if (statusMeta && prevStatus != null) statusMeta.setAttribute('content', prevStatus);
      if (addedStatus) addedStatus.remove();
      if (titleMeta && prevAppTitle != null) titleMeta.setAttribute('content', prevAppTitle);
    };
  }, [player]);

  useEffect(() => {
    const themeMeta = document.head.querySelector('meta[name="theme-color"]');
    if (!themeMeta) return undefined;
    const prev = themeMeta.getAttribute('content');
    themeMeta.setAttribute('content', immersive ? '#070b14' : theme === 'light' ? '#2699ee' : '#07142b');
    return () => {
      if (prev != null) themeMeta.setAttribute('content', prev);
    };
  }, [theme, immersive]);

  useEffect(() => {
    if (standalone && launch?.id) setImmersive(true);
  }, [standalone, launch?.id]);

  useEffect(() => {
    if (!immersive) return undefined;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    return () => {
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    };
  }, [immersive]);

  const request = React.useCallback(async function request(path, method = 'GET', body, requestId) {
    const headers = body === undefined ? {} : {'Content-Type': 'application/json'};
    if (requestId) headers['X-Request-ID'] = requestId;
    if (!path.startsWith('guest/')) {
      const {data} = await supabase.auth.getSession();
      if (!data.session) throw new Error('Sign in to save your runs and settings.');
      headers.Authorization = 'Bearer ' + data.session.access_token;
    }
    const endpoint = path.startsWith('/') ? path : '/arcade/' + path;
    const response = await fetchThroughRestart(api + endpoint, {
      method, headers, ...(body === undefined ? {} : {body: JSON.stringify(body)})
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(
        new Error(typeof data.detail === 'string' ? data.detail : 'Arcade could not complete the request.'),
        {status: response.status},
      );
    }
    if (response.status === 204) return;
    return response.json();
  }, [api, supabase]);

  const forgetCoopRoom = React.useCallback(code => {
    setCoopRoom(current => current?.room === code ? null : current);
  }, []);
  useEffect(() => {
    if (!coopRoom) return;
    return () => {
      if (coopRoom.worker) {
        deleteWorkerCoopRoom(coopRoom.worker, coopRoom.room).catch(() => {});
      } else {
        request('coop/rooms/' + encodeURIComponent(coopRoom.room), 'DELETE').catch(() => {});
      }
    };
  }, [coopRoom, request]);

  const linkWebShare = search.get('link_web_share');
  const linkWebGame = search.get('game') || 'halo-ce';
  const linkWebRoom = search.get('room');
  const validLinkShare = /^[A-Za-z0-9_-]{8,32}$/.test(linkWebShare || '') && /^[a-z0-9][a-z0-9-]{0,63}$/.test(linkWebGame);

  useEffect(() => {
    if (!validLinkShare || session === undefined) return;
    if (session === null) {
      window.location.assign(signInHref);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const issued = await request(`web-profiles/${linkWebGame}/token`, 'POST');
        if (cancelled || !issued?.token) return;
        const safeRoom = /^[A-Za-z0-9_-]{4,128}$/.test(linkWebRoom || '') ? `?room=${encodeURIComponent(linkWebRoom)}` : '';
        window.location.replace(`${player}/arcade/s/${linkWebShare}/${safeRoom}#profile=${encodeURIComponent(issued.token)}`);
      } catch (err) {
        if (!cancelled) setError(err?.message || 'Could not link your Cozy Commons profile.');
      }
    })();
    return () => {cancelled = true;};
  }, [validLinkShare, linkWebShare, linkWebGame, linkWebRoom, session, signInHref, request, player]);

  useEffect(() => {
    const receiveSession = authSession => {
      // A Dice guest is anonymous and cannot use the Commons account endpoints.
      const value = authSession?.user?.is_anonymous ? null : authSession;
      const nextOwner = value?.user.id ?? null;
      if (owner.current !== nextOwner) {
        owner.current = nextOwner;
        setLaunch(null); setInputReady(false); setSettings(null); setControls(null); setHandling(null);
        setRuns([]); setBundle(null); setFinished(false); setExternalServices([]);
        setError(''); setPanel(null); setCoopRoom(null); setSaved(false);
      }
      setSession(value);
    };
    if (!supabase) {receiveSession(null); return undefined;}
    return followSession(supabase, receiveSession);
  }, [supabase]);
  useEffect(() => {
    let cancelled = false;
    takeGuestCatalog().then(listed => {if (!cancelled) setCatalog(listed);})
      .catch(err => {if (!cancelled) setCatalogError(err.message);});
    return () => {cancelled = true;};
  }, []);
  useEffect(() => {
    if (!guest) return;
    if (catalog) setBundle(catalog);
    else if (catalogError) setError(catalogError);
  }, [guest, catalog, catalogError]);
  useEffect(() => {
    if (!signedInId) return;
    let cancelled = false;
    setBundle(null);
    setError('');
    Promise.all([
      request('profile'),
      request(preview ? 'package?v=' + preview : 'package'),
      request('external').catch(() => ({services: []})),
    ]).then(([profile, installed, ext]) => {
      if (cancelled) return;
      setSettings(profile);
      setBundle(installed);
      setExternalServices(Array.isArray(ext?.services) ? ext.services : []);
    }).catch(err => {if (!cancelled) setError(err.message);});
    return () => {cancelled = true;};
  }, [signedInId, request, preview]);
  async function launchExternal(serviceId) {
    if (!session || launchingExternal) return;
    setLaunchingExternal(serviceId); setError('');
    const launchTab = openWaitingTab();
    try {
      const result = await request('external/' + encodeURIComponent(serviceId) + '/launch', 'POST');
      if (!result?.url) throw new Error('Could not launch external game.');
      rememberGame(serviceId);
      if (launchTab) launchTab.location.replace(result.url);
      else window.location.assign(result.url);
    } catch (err) {
      launchTab?.close();
      setError(err.message || 'Could not launch external game.');
    } finally {
      setLaunchingExternal('');
    }
  }
  // The shell's movies own DAS and ARR; the drawer shows what they play, read when it opens.
  useEffect(() => {
    if (!session || !panel || !shellSelection) return;
    let cancelled = false;
    request('handling').then(value => {if (!cancelled) setHandling(value);})
      .catch(() => { /* The game's own Settings still show it. */ });
    return () => {cancelled = true;};
  }, [panel, shellSelection, session?.user.id]);
  // Controls and history belong to the selected game.
  useEffect(() => {
    if (!session || unranked) return;
    let cancelled = false;
    Promise.all([request('controls?game=' + game), request(historyPath)]).then(([bindable, history]) => {
      if (!cancelled) {setControls(bindable); setRuns(history);}
    }).catch(err => {if (!cancelled) setError(err.message);});
    return () => {cancelled = true;};
  }, [session?.user.id, game, historyPath]);
  const heldRoomChecked = useRef(false);
  useEffect(() => {
    if (heldRoomChecked.current || ephemeral || !session || !bundle || launch || joinRoom || !rstrisHub?.shell) return;
    heldRoomChecked.current = true;
    request('rooms/held').then(held => {
      if (held?.room && owner.current === session.user.id) play({game: 'battle', room: held.room, rejoin: true});
    }).catch(() => {});
  }, [ephemeral, session, bundle, launch, joinRoom, rstrisHub?.shell]);
  const recipes = Array.isArray(bundle?.recipes) ? bundle.recipes : [];
  const coopRooms = Array.isArray(bundle?.coop_rooms) ? bundle.coop_rooms : [];
  // Replace the listener in the same commit as the iframe and its origin.
  React.useLayoutEffect(() => {
    if (!launch) return;
    const practicing = launch.game === 'practice';
    const sparring = launch.game === 'battle-practice';
    let worker;
    const send = message => frame.current?.contentWindow?.postMessage(message, frameOrigin);
    if (practicing) {
      try {
        coach.current = createPracticeCoach({client: startCoach(), reconnect: startCoach, rank: coachRank, unaided, onChange: setCoachView,
          showGhosts: (serial, ghosts) => send({type: 'arcade-coach-plan', serial, ghosts})});
      } catch {
        setCoachUnavailable(true);
      }
    }
    if (sparring) {
      try {
        worker = new Worker(new URL('./coach/opponent-worker.js', import.meta.url), {type: 'module'});
        worker.onmessage = ({data}) => send({type: 'arcade-bot-input', ...data});
        worker.onerror = () => setCoachUnavailable(true);
      } catch {
        setCoachUnavailable(true);
      }
    }
    const receive = event => {
      if (event.origin !== frameOrigin || event.source !== frame.current?.contentWindow) return;
      const {type} = event.data || {};
      if (type === 'arcade-ready') {
        setInputReady(false);
        const baseSettings = ephemeral ? GUEST_SETTINGS : settings;
        const launchSettings = classicCabinet
          ? {...baseSettings, display: classicDisplayRef.current}
          : shell ? {...baseSettings, display: {perfHud: shellPerfHudRef.current}} : baseSettings;
        send({type: 'arcade-launch', launch, settings: launchSettings});
      }
      if (type === 'arcade-input-ready') {
        setInputReady(true);
        activeLoad.current?.ready();
        if (guest && BOXHEAD_GAMES.has(launch?.game)) {
          const binding = guestBoxheadRef.current[launch.game] || boxheadDefaultBindingFor(launch.game);
          send({
            type: 'arcade-controls', ...invertBinding(binding),
            mouseAssist: classicDisplayRef.current.mouseAssist,
            autoPause: classicDisplayRef.current.autoPause,
          });
        }
      }
      if (type === 'arcade-pads' && Number.isInteger(event.data.count)) setPadCount(event.data.count);
      if (shell && type === 'arcade-shell-mode' && SHELL_VIEWS.has(event.data.mode)) setShellView(event.data.mode);
      if (type === 'arcade-result') {
        activeLoad.current = null;
        if (!shell) setFinished(true);
        coach.current?.review();
        if (!ephemeral) request(shell ? 'runs' : 'runs?game=' + launch.game)
          .then(setRuns).catch(err => setError(err.message));
      }
      if (type === 'arcade-error') {
        const message = 'The game could not continue. Start a new game to retry.';
        activeLoad.current?.fail({errorClass: 'game_error'}, message, readEvidence(event.data));
        setError(message);
      }
      if (sparring && type === 'arcade-bot-spawn') {
        worker?.postMessage({serial: event.data.serial, spawn: event.data.spawn, style: opponent});
      }
      if (sparring && type === 'arcade-bot-in-play') setOpponentActive(true);
      if (practicing && type === 'arcade-coach-spawn') {
        setCoachStarted(true);
        coach.current?.spawn(event.data);
      }
      if (practicing && type === 'arcade-coach-clear') coach.current?.clear();
    };
    addEventListener('message', receive);
    return () => {
      removeEventListener('message', receive);
      coach.current?.close();
      coach.current = null;
      worker?.terminate();
    };
  }, [launch, settings, frameOrigin, ephemeral, opponent, shell]);
  // Back/forward and a new cabinet link both leave the active player.
  React.useLayoutEffect(() => {
    routeVersion.current += 1;
    returnToModes();
    setPanel(null);
  }, [requestedGame, invite, preview]);
  useEffect(() => {if (finished) replay.current?.focus();}, [finished]);
  const touchAvailable = Boolean(launch?.input?.targets && Object.keys(launch.input.targets).length);
  const shooter = launch?.kind === 'flash' && Boolean(launch.input?.targets?.jump);
  const classicPad = boxheadCabinet || shooter;
  const padSupported = !classicLaunch || classicPad;
  const padOn = shell ? shellPad : touch;
  const showPadToggle = (shell || (classicPad && (isTouchDevice || padOn))) && touchAvailable;
  const togglePad = () => (shell ? setShellPad(value => !value) : setTouch(value => !value));
  const showPad = padOn && padSupported && touchAvailable && inputReady && !finished;
  useEffect(() => {
    if (!inputReady || showPad || (shell && isTouchDevice)) {setAway(false); return;}
    frame.current?.contentWindow?.focus();
    let timer;
    // Focus moves into the frame after the page's blur, so read it once the move settles.
    const check = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setAway(document.hasFocus() && document.activeElement !== frame.current));
    };
    addEventListener('focus', check); addEventListener('blur', check); document.addEventListener('focusin', check);
    return () => {
      clearTimeout(timer);
      removeEventListener('focus', check); removeEventListener('blur', check); document.removeEventListener('focusin', check);
    };
  }, [inputReady, launch, showPad]);
  function refocus() {frame.current?.contentWindow?.focus(); frame.current?.focus(); setAway(false);}
  useEffect(() => {
    if (!panel) return;
    panelClose.current?.focus();
    // Controls marks an Escape it uses to cancel a binding.
    const close = event => {if (event.key === 'Escape' && !event.defaultPrevented) closePanel();};
    addEventListener('keydown', close);
    return () => removeEventListener('keydown', close);
  }, [panel]);
  function chooseRank(rank) {
    setCoachRank(rank);
    saveRank(rank);
    coach.current?.setRank(rank);
  }
  function chooseUnaided(next) {
    setUnaided(next);
    coach.current?.setUnaided(next);
  }
  function closePanel() {setPanel(null); panelButton.current?.focus();}
  function togglePanel(name, event) {
    panelButton.current = event.currentTarget;
    setPanel(open => open === name ? null : name);
  }
  const refocusVisible = Boolean(launch && away && !finished && !panel);
  const finishedVisible = Boolean(launch && !shell && finished && !panel);
  useCouchGamepads({
    active: Boolean(panel || refocusVisible || finishedVisible),
    rootRef: arcadeRef,
    onCloseDrawer: panel ? closePanel : undefined,
    onAccept: refocusVisible ? refocus : undefined,
    onStart: refocusVisible ? refocus : (finishedVisible ? () => play() : undefined),
  });
  useEffect(() => {
    const back = event => {if (event.persisted) setOpening(null);};
    addEventListener('pageshow', back);
    return () => removeEventListener('pageshow', back);
  }, []);
  async function play(options = {}) {
    if (launchPending.current) return;
    launchPending.current = true; setLaunching(true);
    setError(''); setSaved(false);
    const launchOwner = owner.current;
    const launchRoute = routeVersion.current;
    const stillHere = () => owner.current === launchOwner && routeVersion.current === launchRoute;
    const targetGame = options?.game || game;
    const targetVersion = options?.version || bundle?.preview_digest || null;
    activeLoad.current?.abandoned();
    const load = beginLoad(targetGame, targetVersion || bundle?.version);
    activeLoad.current = load;
    try {
      if (!ephemeral && !shellSelection && !classicSelection && !targetVersion) {
        const profile = await request('profile', 'PUT', settings, load.nextId());
        if (!stillHere()) return;
        setSettings(profile);
      }
      const code = options.room || joinRoom;
      const room = !ephemeral && /^[\w-]{1,64}\.[\w-]{1,64}$/.test(code || '') ? code : null;
      const payload = {game: targetGame};
      if (room) payload.room = room;
      if (room && options.rejoin === true) payload.rejoin = true;
      if (targetVersion && !guest) payload.version = targetVersion;
      const target = bundle?.games?.find(item => item.id === targetGame);
      if (target?.kind === 'web_bundle') setOpening(target);
      const next = await request(ephemeral && !payload.version ? 'guest/sessions' : 'sessions', 'POST', payload, load.nextId());
      if (!stillHere()) {setOpening(null); return;}
      load.session();
      rememberGame(targetGame);
      if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        load.left();
        window.location.assign(`${next.launch_url}${webBundleQuery(next, joinRoom)}#${webBundleHash(next)}`);
        return;
      }
      // The code is used once: Play again starts without it.
      if (joinRoom && room) setSearch(previous => {
        const kept = new URLSearchParams(previous);
        kept.delete('room');
        return kept;
      }, {replace: true});
      setCoachView(null); setCoachStarted(false); setCoachUnavailable(false); setOpponentActive(false);
      setCoopRoom(current => current?.game_id === next.game ? current : null);
      setInputReady(false); setShellView(next.shell_mode || 'hub'); setLaunch(next); setFinished(false);
      if (options.host) setPanel('coop');
    } catch (err) {
      setOpening(null);
      if (stillHere()) {
        load.fail(err);
        setError(err.message);
      }
    }
    finally {launchPending.current = false; setLaunching(false);}
  }
  const autoplay = route.state?.play === true;
  useEffect(() => {
    if (!autoplay || !ready || !bundle?.installed || !detail) return;
    navigate(route.pathname + route.search, {replace: true, state: null});
    play();
  }, [autoplay, ready, bundle?.installed, detail?.id]);
  async function openCoopRoom() {
    if (creatingCoop) return;
    setCreatingCoop(true); setError('');
    try {
      const activeFrame = frame.current;
      const targetGame = launch?.game || game;
      const worker = await requestCoopTicket(request, targetGame);
      const created = worker
        ? await createWorkerCoopRoom(worker, targetGame)
        : await request('coop/rooms', 'POST', {game_id: targetGame});
      if (activeFrame === frame.current) {
        setCoopRoom(worker ? {...created, worker} : created);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setCreatingCoop(false);
    }
  }
  async function save() {
    setError('');
    try {
      const wanted = nameDraft?.trim();
      if (wanted != null && wanted !== (settings.nickname || '')) {
        const {nickname} = await request('profile/name', 'PUT', {nickname: wanted});
        setSettings(previous => ({...previous, nickname})); setNameDraft(null);
      }
      await request('profile', 'PUT', settings); setSaved(true);
    }
    catch (err) {setError(err.message);}
  }
  async function install(file) {
    if (!file) return;
    setInstalling(true); setError('');
    try {
      const {data} = await supabase.auth.getSession();
      const response = await fetch(api + '/arcade/package', {method:'POST',
        headers:{Authorization:'Bearer ' + data.session.access_token, 'Content-Type':'application/gzip'}, body:file});
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || 'Unable to install the game package.');
      setBundle(await request(preview ? 'package?v=' + preview : 'package'));
    } catch (err) {setError(err.message);}
    finally {setInstalling(false);}
  }
  function update(name, value) {setSettings(previous => ({...previous, [name]: value})); setSaved(false);}
  function returnToModes() {
    setCoopRoom(null);
    activeLoad.current?.abandoned();
    activeLoad.current = null;
    setInputReady(false); setLaunch(null); setFinished(false); setError(''); setPadCount(0); setImmersive(false);
    if (stage.current && document.fullscreenElement === stage.current) void document.exitFullscreen();
  }
  function updateClassicDisplay(patch) {
    setClassicDisplay(prev => {
      const next = {...prev, ...patch};
      try { localStorage.setItem(CLASSIC_DISPLAY_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      if (frame.current?.contentWindow && classicCabinet) {
        if ('upscale' in patch || 'perfHud' in patch) {
          frame.current.contentWindow.postMessage({type: 'arcade-display', upscale: next.upscale, perfHud: next.perfHud}, frameOrigin);
        }
        if ('mouseAssist' in patch || 'autoPause' in patch) {
          frame.current.contentWindow.postMessage({
            type: 'arcade-controls', mouseAssist: next.mouseAssist, autoPause: next.autoPause,
          }, frameOrigin);
        }
      }
      return next;
    });
  }
  function pushLiveControls(binding, display = classicDisplay) {
    if (frame.current?.contentWindow && inputReady) {
      frame.current.contentWindow.postMessage({
        type: 'arcade-controls', ...invertBinding(binding),
        mouseAssist: display.mouseAssist, autoPause: display.autoPause,
      }, frameOrigin);
    }
  }
  const boxheadKey = boxheadGameId || 'boxhead-2play';
  const activeBoxheadBinding = !guest && controls?.game === boxheadKey
    ? controls.binding : (guestBoxhead[boxheadKey] || boxheadDefaultBindingFor(boxheadKey));
  const activeBoxheadActions = !guest && controls?.game === boxheadKey && controls.actions?.length
    ? controls.actions : boxheadActionsFor(boxheadKey);
  const isBoxheadSolo = Boolean(activeBoxheadBinding?.keys?.up === 'KeyW');
  function rebindBoxhead(binding) {
    if (guest) {
      setGuestBoxhead(prev => {
        const next = {...prev, [boxheadKey]: binding};
        try { localStorage.setItem(BOXHEAD_GUEST_CONTROLS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
        return next;
      });
    } else {
      setControls(previous => previous?.game === boxheadKey
        ? {...previous, binding}
        : {game: boxheadKey, actions: boxheadActionsFor(boxheadKey), binding});
      setSettings(previous => previous ? {...previous, controls: {...previous.controls, [boxheadKey]: binding}} : previous);
      setSaved(false);
    }
    pushLiveControls(binding);
  }
  function toggleBoxheadPreset() {
    const nextKeys = isBoxheadSolo ? {} : boxheadSoloKeysFor(boxheadKey);
    rebindBoxhead({keys: nextKeys, pad: {...(activeBoxheadBinding?.pad || boxheadDefaultBindingFor(boxheadKey).pad)}});
  }
  function switchClassicGame(nextId) {
    if (!nextId || nextId === launch?.game) return;
    setSearch(previous => {
      const next = new URLSearchParams(previous);
      next.set('game', nextId);
      next.delete('coop'); next.delete('role');
      return next;
    }, {replace: true, state: {play: true}});
  }
  function goToCatalog() {
    returnToModes();
    if (requestedGame) setSearch(previous => {
      const next = new URLSearchParams(previous);
      next.delete('game');
      next.delete('coop'); next.delete('role');
      return next;
    });
  }
  function rebind(binding) {
    setControls(previous => ({...previous, binding}));
    setSettings(previous => ({...previous, controls: {...previous.controls, [controls.game]: binding}})); setSaved(false);
  }
  async function fullscreen() {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }
    if (immersive) {
      setImmersive(false);
      return;
    }
    if (document.fullscreenEnabled && stage.current?.requestFullscreen) {
      await stage.current.requestFullscreen();
      return;
    }
    setImmersive(true);
  }
  function exitFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    if (immersive) setImmersive(false);
  }
  function touchInput(action, down) {
    const player = frame.current;
    if (!player?.contentWindow) return;
    setAway(false);
    player.contentWindow.postMessage({type: 'arcade-touch', action, down}, frameOrigin);
  }
  function touchAim(aim) {
    const player = frame.current;
    if (!player?.contentWindow) return;
    setAway(false);
    player.contentWindow.postMessage({type: 'arcade-aim', ...aim}, frameOrigin);
  }
  function shellGo(target) {
    const win = frame.current?.contentWindow;
    if (!win) return;
    setShellView(target);
    win.postMessage({type: 'arcade-shell-go', target}, frameOrigin);
    win.focus();
  }
  function toggleTheme() {
    setTheme(prev => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
      return next;
    });
  }
  const installer = !preview && bundle?.can_install && <label className="arcade-install">Install game package
    <input type="file" accept=".tar.gz,application/gzip" disabled={installing} onChange={event => install(event.target.files[0])}/>
    {installing && <span role="status">Installing…</span>}</label>;
  const recentBest = runs.reduce((best, run) => {
    const elapsed = run.metrics?.elapsed_ms;
    return run.game === 'sprint' && run.complete && run.metrics?.lines >= 40 && elapsed > 0
      ? Math.min(best ?? Infinity, elapsed) : best;
  }, null);
  const playLabel = detail?.id === 'rstris'
    ? 'Play Tetris Friends'
    : detail?.kind === 'web_bundle'
      ? `Play ${detail.title}`
      : unranked ? 'Start practice' : guest ? 'Play as guest' : 'Play';
  const runHistory = <RunHistory runs={runs} game={game}/>;
  const boardModes = !session || ephemeral || !rstrisHub?.shell || !detail ? [] :
    detail === rstrisHub ? BOARD_MODES : BOARD_MODES.filter(id => id === detail.id);
  const boards = boardModes.length > 0 && <Leaderboards request={request} modes={boardModes}
    avatarBase={bundle?.avatar_base ? player + bundle.avatar_base : null} />;
  const shellTabs = [{id: 'hub', label: 'Hub'}, {id: 'sprint', label: 'Sprint', key: '1'}, {id: 'marathon', label: 'Marathon', key: '2'}, {id: 'battle', label: 'Battle', key: '3'}, {id: 'practice', label: 'Practice', key: '4'}, ...(launch?.rooms ? [{id: 'room', label: '2P Room', key: 'F'}] : [])];
  const marathonBest = runs.reduce((best, run) => run.game === 'marathon' && run.complete && run.metrics?.score > 0 ? Math.max(best ?? 0, run.metrics.score) : best, null);
  const battleWins = runs.filter(run => run.game === 'battle' && run.complete && run.metrics?.won).length;
  const unifiedCabinet = shell || classicCabinet;
  return <main className="arcade" ref={arcadeRef} data-game={game} data-theme={theme} data-portal={!launch || undefined} data-shell-cabinet={unifiedCabinet || undefined} data-standalone={standalone || undefined} data-immersive={immersive || undefined}>
    <header className="arcade-bar">
      <a className="arcade-home" href="/"><House size={18} className="arcade-bar-icon" aria-hidden="true" /><span className="arcade-bar-label">Cozy Commons</span></a>
      <h1><Link to="/arcade" onClick={() => {if (launch) returnToModes();}}><PortalLogo /></Link></h1>
      {launch && !unifiedCabinet && <button onClick={goToCatalog} disabled={launching}>← Modes</button>}
      {!shell && !unranked && !classicSelection && session && settings && <button className="arcade-panel-toggle" aria-expanded={panel === 'settings'} aria-controls="arcade-settings" onClick={event => togglePanel('settings', event)}><Settings size={18} className="arcade-bar-icon" aria-hidden="true" /><span className="arcade-bar-label">Settings</span></button>}
      <button type="button" className="arcade-theme-toggle" aria-pressed={theme === 'light'}
        onMouseDown={event => event.preventDefault()} onClick={toggleTheme}
        title={theme === 'dark' ? 'Switch to light daylight skyline' : 'Switch to dark starfall skyline'}>
        {theme === 'dark' ? <><Sun size={15} aria-hidden="true" /><span className="arcade-bar-label">Light</span></> : <><Moon size={15} aria-hidden="true" /><span className="arcade-bar-label">Dark</span></>}
      </button>
      {supabase && <ArcadeAccount />}
    </header>
    {shell && <div className="arcade-shell-subbar">
      <button type="button" className="arcade-shell-back" onClick={goToCatalog} disabled={launching}>← All Games</button>
      <nav className="arcade-shell-tabs" aria-label="Tetris Friends modes">
        {shellTabs.map(tab => <button key={tab.id} type="button" className={shellView === tab.id ? 'active' : undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => shellGo(tab.id)}>
          {tab.label}{tab.key && <kbd>{tab.key}</kbd>}
        </button>)}
      </nav>
      <div className="arcade-shell-tools">
        {!ephemeral && settings && <button type="button" className="arcade-handle-btn" aria-expanded={panel === 'settings'} aria-controls="arcade-settings"
          onMouseDown={event => event.preventDefault()} onClick={event => togglePanel('settings', event)}>
          {bundle?.avatar_base && settings.avatar && <img className="arcade-tile-mini" src={player + bundle.avatar_base + settings.avatar} alt="" width="20" height="20" />}
          {settings.nickname || 'Arcade name'}
        </button>}
        {!ephemeral && <button type="button" aria-expanded={panel === 'runs'} aria-controls="arcade-runs-panel"
          onMouseDown={event => event.preventDefault()} onClick={event => togglePanel('runs', event)}>Your runs</button>}
        {touchAvailable && padOn && navigator.vibrate && <button type="button" aria-pressed={haptics}
          onMouseDown={event => event.preventDefault()} onClick={() => setHaptics(value => !value)}>Haptics</button>}
        <button type="button" aria-pressed={shellPerfHud} onMouseDown={event => event.preventDefault()}
          onClick={() => setShellPerfHud(value => {
            const next = !value;
            frame.current?.contentWindow?.postMessage({type: 'arcade-display', perfHud: next}, frameOrigin);
            return next;
          })}>Perf</button>
        <button type="button" onMouseDown={event => event.preventDefault()}
          onClick={() => fullscreen().catch(() => setImmersive(true))}>Fullscreen</button>
      </div>
    </div>}
    {classicCabinet && <div className="arcade-shell-subbar arcade-classic-subbar">
      <div className="arcade-classic-head">
        <button type="button" className="arcade-shell-back" onClick={goToCatalog} disabled={launching}>← All Games</button>
        {switchableGames.length > 1 ? (
          <select className="arcade-game-jump" aria-label="Switch game" value={launch.game} disabled={launching}
            onChange={e => switchClassicGame(e.target.value)}>
            {switchableGames.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        ) : (
          <strong className="arcade-classic-title">{launch.title || current?.title}</strong>
        )}
      </div>
      {boxheadCabinet && installedBoxhead.length > 1 && <nav className="arcade-shell-tabs" aria-label="Boxhead Series games">
        {installedBoxhead.map(item => <button key={item.id} type="button"
          className={launch.game === item.id ? 'active' : undefined}
          disabled={launching}
          onMouseDown={event => event.preventDefault()}
          onClick={() => switchClassicGame(item.id)}>
          {BOXHEAD_TAB_LABELS[item.id] || item.title}
        </button>)}
      </nav>}
      {launch.kind === 'flash' && <div className="arcade-shell-tabs" role="group" aria-label="Upscaling and performance">
        {UPSCALE_OPTIONS.map(opt => <button key={opt.id} type="button"
          className={classicDisplay.upscale === opt.id ? 'active' : undefined}
          aria-pressed={classicDisplay.upscale === opt.id} title={opt.title}
          onMouseDown={event => event.preventDefault()}
          onClick={() => updateClassicDisplay({upscale: opt.id})}>
          {opt.label}
        </button>)}
      </div>}
      <div className="arcade-shell-tools">
        {boxheadCabinet && <button type="button"
          aria-pressed={isBoxheadSolo}
          title={isBoxheadSolo ? 'Switch to Classic Arrows keyboard' : 'Switch to Modern WASD + Space'}
          onMouseDown={event => event.preventDefault()}
          onClick={toggleBoxheadPreset}>
          {isBoxheadSolo ? 'Solo WASD' : (boxheadKey === 'boxhead-2play' ? 'Classic 2P' : 'Arrows')}
        </button>}
        {boxheadCabinet && <button type="button" aria-expanded={panel === 'classic-controls'} aria-controls="arcade-classic-controls"
          onMouseDown={event => event.preventDefault()} onClick={event => togglePanel('classic-controls', event)}>
          Controls
        </button>}
        {launch.kind === 'flash' && <button type="button" aria-pressed={classicDisplay.perfHud}
          title="Toggle live FPS and frame-time HUD"
          onMouseDown={event => event.preventDefault()}
          onClick={() => updateClassicDisplay({perfHud: !classicDisplay.perfHud})}>
          FPS
        </button>}
        {coopSupported && session && <button type="button" aria-expanded={panel === 'coop'} aria-controls="arcade-coop-panel"
          onMouseDown={event => event.preventDefault()} onClick={event => togglePanel('coop', event)}>Host Co-op</button>}
        {!finished && <button type="button" onMouseDown={event => event.preventDefault()}
          onClick={() => play()} disabled={!bundle?.installed || installing || launching}>{launching ? 'Starting…' : 'New game'}</button>}
        <button type="button" onMouseDown={event => event.preventDefault()}
          onClick={() => fullscreen().catch(() => setImmersive(true))}>Fullscreen</button>
      </div>
    </div>}
    {!launch && <PackagePreview bundle={bundle} unavailable={Boolean(preview && (guest || (!bundle && error)))} />}
    {error && <p className="arcade-error" role="alert">{error}{!failedLoad && stamp(error)}</p>}
    {opening && <div className="arcade-opening"><GameLoading game={opening} art={<GameCover game={opening} />} /></div>}
    {!listing && !error ? <ArcadeSkeleton theme={theme} /> :
      (listing || guest || settings) && <>
        {!launch ? <Portal series={series} identity={session ? {...identity, user_id: session.user.id} : null} games={modes} covers={bundle?.covers} hub={rstrisHub} ready={ready} request={request}
          couchNavDisabled={Boolean(panel)}
          onMode={id => play({game: id})} onHost={() => play({host: true})} invite={invite}
          guestSeat={invite ? (session ? <CoopGuest key={invite} room={invite} game={detail?.id || game} request={request} /> :
            <SignInGate title={`Sign in to join ${detail.title}`}>Your friend saved you the Player 2 seat in room {invite}.</SignInGate>)
            : guest && xboxRequest ? (
              <SignInGate title={`Sign in to play ${xboxRequest.title}`}>{joinRoom ? 'Your friend’s room opens as soon as you’re signed in.' : null}</SignInGate>
            ) : guest && joinRoom && detail ? (
              <SignInGate title={`Sign in to join ${detail.title}`}>Your friend’s room opens as soon as you’re signed in.</SignInGate>
            ) : null}
          history={!ephemeral && <div className="arcade-lobby-history">{runHistory}</div>} boards={boards} detail={detail} guest={guest} photo={photo} canSignIn={!!supabase} recentBest={recentBest}
          recipes={recipes} coopRooms={coopRooms} launching={launching}
          externalServices={guest ? [] : externalServices} launchingExternal={launchingExternal} onLaunchExternal={launchExternal}
          onPlayRecipe={recipe => play({game: recipe.game_id, version: recipe.package_digest})}>
          {ready && <>
          {bundle && !bundle.installed && <p role="status">{guest ? 'No games are available for guest play right now.' : 'The game package has not been installed.'}</p>}
          {bundle && !bundle.installed && installer}
          <button className="arcade-play" onClick={() => play()} disabled={!bundle?.installed || installing || launching}>{launching ? 'Starting…' : playLabel}</button>
          {battlePractice && <div className="arcade-opponent">
            <label>Opponent <select value={opponent} disabled={launching} onChange={e => setOpponent(e.target.value)}>
              {Object.entries(OPPONENTS).map(([id, rival]) => <option key={id} value={id}>{rival.name}</option>)}
            </select></label>
            <p className="arcade-note">{OPPONENTS[opponent].description} Unranked.</p>
          </div>}
          {practice && <p className="arcade-note">Unranked. The coach judges each piece after it locks and speaks up at most once in ten. Practice runs aren’t saved. Start practice plays a Sprint with Tetris Friends rules; League S2 is only in the drills below.</p>}
          {practice && <React.Suspense fallback={null}><TetrisDrills rank={coachRank} onRank={chooseRank} /></React.Suspense>}
          {(touch || isIOS) && !standalone && !document.fullscreenEnabled &&
            <p className="arcade-note">For true fullscreen on iPhone, tap Safari’s Share menu → Add to Home Screen, then open Cozy Arcade.</p>}
          </>}
        </Portal> : <div className="arcade-layout" data-touch={padSupported && padOn && touchAvailable || undefined} data-centered={unifiedCabinet || undefined}>
        <div className="arcade-stage" ref={stage} data-touch={padSupported && padOn && touchAvailable || undefined}
          data-shell-pad={showPadToggle || undefined}
          data-shooter={shooter || undefined}
          data-immersive={immersive || undefined}
          data-portrait-fill={shell || undefined}
          style={aspectStyle(launch?.aspect || current?.aspect)}>
          <div className="arcade-board">
            <iframe key={launch.id} ref={frame} src={frameSource} title={(launch.title || 'Sprint') + ' game'} onLoad={frameLoaded} sandbox="allow-scripts allow-same-origin" allow="autoplay; fullscreen; gamepad" />
            {!['ready', 'unsure'].includes(loading.stage) && <GameLoading key={'loading-' + launch.id} loading={loading} onRetry={() => (loading.blank && navigator.onLine !== false ? page.reload() : play())}
              game={{...current, title: launch.title || current?.title, loading: launch.loading}} art={current && <GameCover game={current} />}>
              {failedLoad && <div className="cozy-load-code"><IncidentStamp code={failedLoad.code} at={failedLoad.at} /></div>}
            </GameLoading>}
            {away && !finished && <button className="arcade-refocus" onClick={refocus}>
              <span>Click to keep playing<small>The game lost keyboard focus.</small></span></button>}
            {practice && inputReady && !coachStarted && !finished &&
              <button className="arcade-practice-start" onMouseDown={event => event.preventDefault()} onClick={() => {
                frame.current?.contentWindow?.focus();
                frame.current?.contentWindow?.postMessage({type: 'arcade-practice-start'}, frameOrigin);
              }}>Start round</button>}
            {!shell && finished && <section className="arcade-finish" aria-label="Run finished">
              <div>
                <h2>Run finished</h2>
                {ephemeral && <p>{unranked ? "Practice runs aren’t saved." : "Guest runs aren’t saved."}</p>}
                <button ref={replay} className="arcade-play" onClick={() => play()} disabled={launching}>{launching ? 'Starting…' : 'Play again'}</button>
              </div>
            </section>}
          </div>
          <div className="arcade-immersive-bar">
            {standalone && <button type="button" className="arcade-immersive-btn" onMouseDown={event => event.preventDefault()}
              onClick={goToCatalog} disabled={launching}>← Games</button>}
            <div className="arcade-immersive-actions">
              {showPadToggle && <button type="button" className="arcade-immersive-btn"
                aria-pressed={padOn} onMouseDown={event => event.preventDefault()}
                onClick={togglePad}>{padOn ? 'Hide pad' : 'Show pad'}</button>}
              {!standalone && <button type="button" className="arcade-exit-fullscreen" onMouseDown={event => event.preventDefault()}
                onClick={exitFullscreen}>Exit fullscreen</button>}
            </div>
          </div>
          {padSupported && showPad && <TouchControls key={launch.id} targets={launch.input.targets} onInput={touchInput} onAim={boxheadCabinet ? touchAim : undefined} haptics={haptics}/>}
          {showPadToggle && <div className="arcade-shell-pad-toggle">
            <button type="button" aria-expanded={padOn} onMouseDown={event => event.preventDefault()}
              onClick={togglePad}>{padOn ? 'Hide buttons' : 'Show buttons'}</button>
          </div>}
        </div>
        {shell ? <section className="arcade-shell-strip" aria-label="Tetris Friends overview">
          {!guest ? <dl className="arcade-shell-bests">
            <div><dt>Sprint PB</dt><dd>{recentBest == null ? '—' : (recentBest / 1000).toFixed(2) + ' s'}</dd></div>
            <div><dt>Marathon</dt><dd>{marathonBest == null ? '—' : marathonBest.toLocaleString()}</dd></div>
            <div><dt>Battle wins</dt><dd>{battleWins}</dd></div>
            {handling && <div><dt>Handling</dt><dd>{handling.das_ms} / {handling.arr_ms} ms</dd></div>}
          </dl> : <p className="arcade-shell-guest">Sign in to sync personal bests, HHKB keys &amp; Coaching v2</p>}
          <p className="arcade-shell-keys">1–4 Modes · F Friend Room · H Help · Esc Pause</p>
        </section> : classicCabinet ? <section className="arcade-shell-strip arcade-classic-strip" aria-label={(launch.title || 'Game') + ' controls and status'}>
          <div className="arcade-classic-meta">
            {shooter && padOn ? (
              <p className="arcade-shell-keys">Touch the game to aim and shoot.</p>
            ) : boxheadCabinet ? (
              <p className="arcade-shell-keys">
                {isBoxheadSolo
                  ? `WASD Move · Space${classicDisplay.mouseAssist ? ' / Right-click' : ''} Shoot · ${boxheadKey === 'boxhead-2play' || boxheadKey === 'boxhead-zombie-wars' ? 'Q/E' : '1–9'}${classicDisplay.mouseAssist ? ' / Scroll' : ''} Weapons · 0–9 Direct · P Pause`
                  : boxheadKey === 'boxhead-2play'
                    ? 'P1 Arrows + / + ,/. · P2 WASD + Space + Q/E · P Pause'
                    : boxheadKey === 'boxhead-zombie-wars'
                      ? 'Arrows Move · Space Shoot · Z/X Weapons · 1–9 Direct · P Pause'
                      : 'Arrows Move · Space Shoot · 1–9 Weapons · P Pause'}
              </p>
            ) : (
              <p className="arcade-shell-keys">{launch.controls_hint || current?.controls_hint || 'Use keyboard and mouse inside the game.'}</p>
            )}
            {padCount > 0 && <span className="arcade-pad-pill">{padCount >= 2 ? '2P Couch Gamepads' : 'Gamepad Ready'}</span>}
          </div>
          {coopRoom && inputReady && coopSupported && session && (
            <div className="arcade-classic-coop-status">
              <CoopHost room={coopRoom.room} worker={coopRoom.worker || null} player={frame} origin={frameOrigin} request={request} onRoomGone={forgetCoopRoom} />
            </div>
          )}
        </section> : <aside className="arcade-side">
          {current && <div className="arcade-mode"><h2>{current.title}</h2>{(current.description || TAGLINES[current.id]) && <p>{current.description || TAGLINES[current.id]}</p>}</div>}
          <div className="arcade-actions">
            {!finished && <button onClick={() => play()} disabled={!bundle?.installed || installing || launching}>{launching ? 'Starting…' : 'New game'}</button>}
            {/* Keep pointer interaction here from stealing the movie's keyboard focus. */}
            {!ephemeral && !classicLaunch && <button aria-expanded={panel === 'runs'} aria-controls="arcade-runs-panel" onMouseDown={event => event.preventDefault()}
              onClick={event => togglePanel('runs', event)}>Your runs</button>}
            {coopSupported && session && <button aria-expanded={panel === 'coop'} aria-controls="arcade-coop-panel" onMouseDown={event => event.preventDefault()}
              onClick={event => togglePanel('coop', event)}>Host Co-op</button>}
            <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => fullscreen().catch(() => setImmersive(true))}>Fullscreen</button>
          </div>
          {coopRoom && inputReady && coopSupported && session && <CoopHost room={coopRoom.room} worker={coopRoom.worker || null} player={frame} origin={frameOrigin} request={request} onRoomGone={forgetCoopRoom} />}
          {!classicLaunch && touchAvailable && <div className="arcade-actions">
            <button aria-pressed={touch} onMouseDown={event => event.preventDefault()} onClick={() => setTouch(value => !value)}>Touch controls</button>
            {touch && navigator.vibrate && <button aria-pressed={haptics} onMouseDown={event => event.preventDefault()} onClick={() => setHaptics(value => !value)}>Haptics</button>}
          </div>}
          {battlePractice ? <section className="arcade-runs" aria-label="Practice opponent">
            <h3>{OPPONENTS[opponent].name}</h3>
            <p>{coachUnavailable ? 'The built-in opponent will take over.' : OPPONENTS[opponent].description}</p>
            <p className="arcade-note">{opponentActive ? 'In play' : 'Close the game’s Help screen, then select Start.'}</p>
          </section> : practice ? <CoachPanel view={{...coachView, unavailable: coachUnavailable || coachView?.unavailable}} rank={coachRank} unaided={unaided}
            finished={finished} onRank={chooseRank} onUnaided={chooseUnaided}
            onWhy={() => coach.current?.why()} onReview={() => coach.current?.review()} />
            : guest && <p className="arcade-note">Guest mode · runs aren’t saved</p>}
        </aside>}
        </div>}
        {launch && !ephemeral && panel === 'runs' && <aside id="arcade-runs-panel" className="arcade-drawer arcade-runs-drawer" aria-label="Your runs">
          <div className="arcade-drawer-head"><h2>Your runs</h2><button ref={panelClose} onClick={closePanel}>Close</button></div>
          <RunHistory runs={runs} game={game} titled={false}/>
        </aside>}
        {launch && coopSupported && session && panel === 'coop' && <CoopDrawer
          gameId={launch.game || game} room={coopRoom} creating={creatingCoop}
          onCreateRoom={openCoopRoom} onClose={closePanel} closeRef={panelClose} />}
        {boxheadCabinet && panel === 'classic-controls' && <aside id="arcade-classic-controls" className="arcade-drawer" aria-label="Boxhead controls and display">
          <div className="arcade-drawer-head"><h2>Controls &amp; Display</h2><button ref={panelClose} onClick={closePanel}>Close</button></div>
          <section className="arcade-settings" aria-label="Display and performance">
            <label>Upscaling
              <select value={classicDisplay.upscale} onChange={e => updateClassicDisplay({upscale: e.target.value})}>
                {UPSCALE_OPTIONS.map(opt => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
              </select>
            </label>
            <label>Frame pacing
              <select value={classicDisplay.frameRate} onChange={e => updateClassicDisplay({frameRate: Number(e.target.value)})}>
                <option value={60}>60 fps (Smooth)</option>
                <option value={120}>120 fps (Low latency)</option>
                <option value={144}>144 fps</option>
                <option value={0}>50 fps (Original)</option>
              </select>
            </label>
            <label className="arcade-check"><input type="checkbox" checked={classicDisplay.mouseAssist} onChange={e => updateClassicDisplay({mouseAssist: e.target.checked})}/>Experimental: Mouse aim &amp; fire (Right-click + cursor · Scroll weapons)</label>
            {boxheadKey !== 'boxhead-zombie-wars' ? (
              <label className="arcade-check"><input type="checkbox" checked={classicDisplay.autoPause} onChange={e => updateClassicDisplay({autoPause: e.target.checked})}/>Auto-pause when switching tabs</label>
            ) : (
              <p className="arcade-note" style={{gridColumn: '1 / -1'}}>Native auto-pause on tab/window switch is built into Zombie Wars.</p>
            )}
            <label className="arcade-check"><input type="checkbox" checked={classicDisplay.perfHud} onChange={e => updateClassicDisplay({perfHud: e.target.checked})}/>Performance HUD</label>
            {!guest && settings && <label className="arcade-check"><input type="checkbox" checked={settings.sound} onChange={e => update('sound', e.target.checked)}/>Sound</label>}
          </section>
          <Controls game={boxheadKey} actions={activeBoxheadActions} binding={activeBoxheadBinding} onChange={rebindBoxhead}/>
          <p className="arcade-note">Sub-tick tap latching, keyboard/gamepad bindings, upscaling, and mouse assist apply immediately. Frame pacing and Max FPS quality apply on next game launch.</p>
          {!guest && settings && <div className="arcade-drawer-foot"><button className="arcade-save" onClick={save}>Save controls</button>{saved && <span role="status">Saved</span>}</div>}
        </aside>}
        {!unranked && session && settings && panel === 'settings' && <aside id="arcade-settings" className="arcade-drawer" aria-label="Settings">
          <div className="arcade-drawer-head"><h2>Settings</h2><button ref={panelClose} onClick={closePanel}>Close</button></div>
          <section className="arcade-settings" aria-label="Player & Handling">
            <ArcadeName request={request} value={settings.nickname || ''}
              draft={nameDraft} onDraft={next => {setNameDraft(next); setSaved(false);}}
              onSaved={({nickname}) => setSettings(previous => ({...previous, nickname}))} />
            {bundle?.avatar_base && bundle?.avatars?.length > 0 && <div className="arcade-avatar-picker">
              <span>In-game avatar</span>
              <div className="arcade-avatar-grid" role="group" aria-label="In-game avatar">
                {bundle.avatars.map(tile => <button type="button" key={tile}
                  aria-label={'Avatar ' + tile.replace('.gif', '')}
                  aria-pressed={(settings.avatar || '1.gif') === tile}
                  onClick={() => update('avatar', tile)}>
                  <img src={player + bundle.avatar_base + tile} alt="" width="34" height="34" loading="lazy" />
                </button>)}
              </div>
            </div>}
            {shellSelection && handling && <p>DAS {handling.das_ms} ms · ARR {handling.arr_ms} ms</p>}
            {!shell && !shellSelection && <>
              <label>DAS <select value={settings.das_ms} onChange={e => update('das_ms', Number(e.target.value))}>{[280,200,150,133,120].map(ms => <option key={ms} value={ms}>{ms} ms</option>)}</select></label>
              <label>ARR <select value={settings.arr_ms} onChange={e => update('arr_ms', Number(e.target.value))}>{[50,35,17,7,0].map(ms => <option key={ms} value={ms}>{ms} ms</option>)}</select></label>
            </>}
            {!shell && !shellSelection && <label>Frame rate <select value={settings.frame_rate} onChange={e => update('frame_rate', Number(e.target.value))}>{[0,60,100,144,240].map(rate => <option key={rate} value={rate}>{rate ? rate + ' fps' : 'Game default'}</option>)}</select></label>}
            <label className="arcade-check"><input type="checkbox" checked={settings.sound} onChange={e => update('sound', e.target.checked)}/>Sound</label>
          </section>
          {!shell && controls?.game === game && <Controls game={game} actions={controls.actions} binding={controls.binding} onChange={rebind}/>}
          <p className="arcade-note">{shell || shellSelection
            ? 'Changes apply next time you play. Set DAS, ARR and frame rate in the game’s pause menu.'
            : 'Changes apply next time you play.'}</p>
          <div className="arcade-drawer-foot"><button className="arcade-save" onClick={save}>Save settings</button>{saved && <span role="status">Saved</span>}</div>
          {bundle?.installed && installer}
        </aside>}
      </>}
  </main>;
}
