import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import {
  BookOpen,
  Check,
  ChevronRight,
  Compass,
  Crosshair,
  Edit3,
  Film,
  Flame,
  Globe,
  Lock,
  Pin,
  PinOff,
  Play,
  Plus,
  Share2,
  Sparkles,
  StickyNote,
  TrendingUp,
  Upload,
  User,
} from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';
import { useSupabase } from '../contexts/SupabaseContext';
import { lazyWithRecovery } from '../lazyWithRecovery.js';
import {
  addMatchNote,
  deleteMatchNote,
  listMatchNotes,
  analyzeCoachMatch,
  getCoachBootstrap,
  getCoachInsights,
  getCoachProfile,
  getCues,
  getPublicCoachBootstrap,
  getPublicCoachMatch,
  getSharedCoachMatch,
  listCoachMaps,
  listCoachMatches,
  listPlaybooks,
  pinCoachReplay,
  saveCoachProfile,
  saveCues,
  savePlaybook,
  setCoachMatchVisibility,
  uploadParsedReplayFile,
} from './coachApi';
import { formatMapTitle, getAgentIconUrl, getMapVisual } from './coachMaps.js';
import {
  clearCoachBridgeCache,
  clearUserReplayDiskCache,
  fetchLocalNodeHealth,
  fetchLocalNodeRounds,
  getSavedLocalNodeUrl,
  normalizeLocalNodeUrl,
  prefetchCoach3DSession,
  saveLocalNodeUrl,
} from './engine/coachBridge.js';
import CoachCueOverlay from './CoachCueOverlay.jsx';
import { ConnectedPCs, TapeConnect } from './TapeDevices.jsx';
import TapeMark from './TapeMark.jsx';
import CoachTrendChart from './CoachTrendChart.jsx';
import { registerPageAgent } from '@/components/ui/agent';
import { sightOffset } from './engine/study-analysis.js';
import MechanicsCard from './MechanicsCard.jsx';
import TapeToday, { TapeLab } from './TapeToday.jsx';
import TapeReview from './TapeReview.jsx';
import TapeWeek from './TapeWeek.jsx';
import { comparisonText } from './tapeEvidence.js';
import { headlinePills, matchTakeaway } from './matchSummary.js';
import UsagePanel from './UsagePanel.jsx';
import { installUsageCapture, recordUsage, usageWhere } from './usage.js';
import { TapeFilmRoom, TapeSourceLinks } from './TapeFilmRoom.jsx';
import '../design/commons-theme.css';
import './coach.css';
import './habit.css';

const loadViewerChunk = () => import('./CoachViewer3D.jsx');
const matchNotesApi = { addMatchNote, deleteMatchNote, listMatchNotes };
const CoachViewer3D = lazyWithRecovery(loadViewerChunk);

const TAB_ORDER = ['today', 'review', 'week', 'matches', 'lab'];
const OWNER_PAGES = [...TAB_ORDER, 'queue', 'reels', 'trends', 'maps', 'playbooks'];
const SUBVIEW_PARENT = {
  playbooks: { tab: 'lab', label: 'Lab' },
  maps: { tab: 'lab', label: 'Lab' },
  trends: { tab: 'week', label: 'Week' },
  reels: { tab: 'review', label: 'Review' },
  queue: { tab: 'matches', label: 'Matches' },
};
const BOOTSTRAP_CACHE_PREFIX = 'cozy-coach-bootstrap-v1:';

function readBootstrapCache(userId, gameId) {
  if (!userId) return null;
  try {
    const raw = sessionStorage.getItem(`${BOOTSTRAP_CACHE_PREFIX}${userId}:${gameId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeBootstrapCache(userId, gameId, data) {
  if (!userId) return;
  try {
    sessionStorage.setItem(`${BOOTSTRAP_CACHE_PREFIX}${userId}:${gameId}`, JSON.stringify(data));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function patchCachedMatch(userId, targetGame, matchId, patch) {
  const cached = readBootstrapCache(userId, targetGame);
  if (!cached || !Array.isArray(cached.matches)) return;
  writeBootstrapCache(userId, targetGame, {
    ...cached,
    matches: cached.matches.map((m) => (m.match_id === matchId ? { ...m, ...patch } : m)),
  });
}

function clearAllBootstrapCaches() {
  try {
    const toRemove = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(BOOTSTRAP_CACHE_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) sessionStorage.removeItem(k);
  } catch {
    // Ignore storage errors.
  }
}

function formatShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const REEL_LENS = { off_head_height: 'aim', missed_first_head: 'aim' };

function clipVerb(clip) {
  const opp = clip.metrics_json?.opponent_agent || clip.metrics_json?.opponent_name || 'Enemy';
  if (clip.category === 'fall') return 'Fell off map';
  if (clip.metrics_json?.is_kill || clip.category === 'kill') return `Killed ${opp}`;
  return `Died to ${opp}`;
}

const VIEWER_PARAM_KEYS = ['study', 'map', 'replay', 'mode', 'round', 't', 'clip', 'lens', 'throw'];

function CoachWorkspace({ token, userId }) {
  const isSignedIn = Boolean(token);
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => installUsageCapture(document), []);
  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    recordUsage('view', usageWhere(location.search), usageWhere(location.search));
  }, [location.search]);
  const [searchParams, setSearchParams] = useSearchParams();
  const gameId = (searchParams.get('game') || 'valorant').toLowerCase();
  const isSourceGame = gameId === 'csgo' || gameId === 'cs2';
  const pathHandleMatch = location.pathname.match(/^\/(?:tape|coach)\/@([a-zA-Z0-9_-]{2,30})\/?$/);
  const playerParam = (pathHandleMatch ? `@${pathHandleMatch[1]}` : searchParams.get('player') || '').trim();
  const publicLibrary = /^\/(?:tape|coach)\/public\/?$/.test(location.pathname);
  const isOwnerView = isSignedIn && !playerParam && !publicLibrary;
  const gameQuery = gameId === 'valorant' ? '' : `?game=${encodeURIComponent(gameId)}`;
  const publicLibraryHref = `/tape/public${gameQuery}`;
  const habitView = isOwnerView && !isSourceGame;
  const rawTab = (searchParams.get('tab') || (habitView ? 'today' : 'matches')).toLowerCase();
  const allowedTabs = isSourceGame ? ['matches'] : isOwnerView ? OWNER_PAGES : ['matches', 'maps'];
  const tab = allowedTabs.includes(rawTab) ? rawTab : 'matches';

  const cachedInit = useMemo(
    () => (isOwnerView && userId ? readBootstrapCache(userId, gameId) : null),
    [isOwnerView, userId, gameId],
  );
  const [profile, setProfile] = useState(() => cachedInit?.profile || null);
  const [publicProfile, setPublicProfile] = useState(null);
  const [publicPeople, setPublicPeople] = useState([]);
  const [maps, setMaps] = useState(() => cachedInit?.maps || []);
  const [matches, setMatches] = useState(() => cachedInit?.matches || []);
  const [cues, setCues] = useState(() => cachedInit?.cues?.active_cues_json || []);

  const [insights, setInsights] = useState(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState('');

  const [selectedHabit, setSelectedHabit] = useState(() => {
    try { return localStorage.getItem('tape-habit:' + userId); } catch { return null; }
  });
  const marksKey = 'tape-review:' + userId;
  const [marks, setMarks] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(marksKey));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
    } catch {}
    return {};
  });
  function toggleMark(key, value) {
    const next = { ...marks };
    if (next[key] === value) delete next[key];
    else next[key] = value;
    setMarks(next);
    try { localStorage.setItem(marksKey, JSON.stringify(next)); } catch {}
  }
  const week = insights?.week;
  const habits = week?.habits || [];
  const habit = habits.find(h => h.id === selectedHabit) || habits.find(h => h.id === week?.focus?.[0]) || habits[0];
  const reels = insights?.reels || [];
  const habitReel = reels.find(r => r.tag === habit?.reel);
  const latestClips = habitReel?.clips.filter(c => week?.ids?.includes(c.match_id));
  const dailyReel = latestClips?.length
    ? { ...habitReel, clips: latestClips.filter(c => c.match_id === latestClips[0].match_id) }
    : null;
  const reviewReel = reels.find(r => r.clips.length && r.tag === searchParams.get('reel')) || dailyReel || reels.find(r => r.clips.length && r.tag !== 'fall');
  const showLibrary = tab === 'matches' || (tab === 'today' && !habit && Boolean(insights || insightsError));

  const [playbooks, setPlaybooks] = useState([]);
  const [playbooksLoaded, setPlaybooksLoaded] = useState(false);
  const [playbooksError, setPlaybooksError] = useState('');

  const [bootLoading, setBootLoading] = useState(() => !cachedInit);
  const [bootstrapFresh, setBootstrapFresh] = useState(false);
  const [bootError, setBootError] = useState('');
  const [notice, setNotice] = useState('');
  const [activeShare, setActiveShare] = useState(null);
  const shareInputRef = useRef(null);
  const [sharingMatchId, setSharingMatchId] = useState(null);
  const [busyPinId, setBusyPinId] = useState(null);
  const [busyVisibilityId, setBusyVisibilityId] = useState(null);

  // Profile & multi-account inline manager
  const [editingHandle, setEditingHandle] = useState(false);
  const [handleBannerDismissed, setHandleBannerDismissed] = useState(false);
  const [handleDraft, setHandleDraft] = useState('');
  const [accountLabelDraft, setAccountLabelDraft] = useState('');
  const [savingHandle, setSavingHandle] = useState(false);
  const handleInputRef = useRef(null);

  // Cue strip input
  const [cueInput, setCueInput] = useState('');

  // Active 3D study session (synced with URL ?study=...&mode=... so reload & browser Back/Forward work)
  const [viewerTarget, setViewerTarget] = useState(null);
  const studyParam = searchParams.get('study');
  const mapParam = searchParams.get('map');
  const activeTargetParam = studyParam || mapParam;
  const modeParam = searchParams.get('mode');
  const roundParam = searchParams.get('round');
  const timeParam = searchParams.get('t');
  const clipParam = searchParams.get('clip');
  const lensParam = searchParams.get('lens');
  const throwParam = searchParams.get('throw');
  const prevStudyParamRef = useRef(activeTargetParam);
  const dismissedStudyRef = useRef(null);
  const pushedStudyRef = useRef(false);

  // Playbook editor state (pbDirtyRef protects unsaved notes from reload when returning from Flash Lab)
  const [pbMapId, setPbMapId] = useState('bind');
  const [pbSide, setPbSide] = useState('attack');
  const [pbNotes, setPbNotes] = useState('');
  const pbDirtyRef = useRef(false);

  const [uploading, setUploading] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [analyzingAll, setAnalyzingAll] = useState(false);

  // Hybrid Local / Tailnet Tape Node state for CS:GO & CS2 local assets/rounds
  const [localNodeUrl, setLocalNodeUrl] = useState(() => publicLibrary || playerParam ? '' : getSavedLocalNodeUrl());
  const [localNodeDraft, setLocalNodeDraft] = useState(() => getSavedLocalNodeUrl() || 'http://127.0.0.1:8765');
  const [localNodeLoading, setLocalNodeLoading] = useState(false);
  const [localNodeError, setLocalNodeError] = useState('');
  const [localHealth, setLocalHealth] = useState(null);
  const [localRounds, setLocalRounds] = useState([]);

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const activeGameRef = useRef(gameId);
  activeGameRef.current = gameId;
  const swipeStartRef = useRef(null);
  const tabRefs = useRef({});

  useEffect(() => {
    document.title = 'Tape · Cozy Commons';
  }, []);

  useEffect(() => {
    if (activeShare && !activeShare.copied) shareInputRef.current?.focus();
  }, [activeShare]);

  const setTab = useCallback(
    (nextTab, reel = null) => {
      pushedStudyRef.current = false;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('tab', nextTab);
          next.delete('reel');
          if (reel) next.set('reel', reel);
          for (const key of VIEWER_PARAM_KEYS) next.delete(key);
          return next;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  // Keep active tab pill visible when swiping on mobile
  useEffect(() => {
    const el = tabRefs.current[tab];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }, [tab]);

  const loadPlaybooks = useCallback(
    async (activeGame = gameId) => {
      setPlaybooksError('');
      try {
        const res = await listPlaybooks(tokenRef.current, activeGame);
        if (activeGameRef.current !== activeGame) return;
        setPlaybooks(res.playbooks || []);
        setPlaybooksLoaded(true);
      } catch (err) {
        if (activeGameRef.current !== activeGame) return;
        setPlaybooksError(err.message || 'Could not load playbooks');
      }
    },
    [gameId],
  );

  // Close 3D viewer ONLY when ?study= / ?map= transitions from present -> absent (browser Back or in-app Back),
  // avoiding React Router BrowserRouter's startTransition lag on the first click.
  useEffect(() => {
    const prev = prevStudyParamRef.current;
    prevStudyParamRef.current = activeTargetParam;
    if (prev && !activeTargetParam) {
      dismissedStudyRef.current = null;
      pushedStudyRef.current = false;
      setViewerTarget(null);
      if (isOwnerView) loadPlaybooks(gameId);
    }
  }, [activeTargetParam, gameId, isOwnerView, loadPlaybooks]);

  const setGame = useCallback(
    (nextGame) => {
      pushedStudyRef.current = false;
      setViewerTarget(null);
      setActiveShare(null);
      setNotice('');
      setBootError('');
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextGame === 'valorant') next.delete('game');
          else next.set('game', nextGame);
          next.delete('tab');
          next.delete('reel');
          for (const key of VIEWER_PARAM_KEYS) next.delete(key);
          return next;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  const rejectViewerTarget = useCallback(
    (message) => {
      setBootError(message);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const key of VIEWER_PARAM_KEYS) next.delete(key);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const connectLocalNode = useCallback(async (rawUrl, { silent = false } = {}) => {
    const normalized = normalizeLocalNodeUrl(rawUrl);
    if (!normalized) {
      if (!silent) setLocalNodeError('Enter a valid http:// or https:// address (e.g. http://127.0.0.1:8765).');
      return;
    }
    setLocalNodeLoading(true);
    setLocalNodeError('');
    try {
      const [health, roundsRes] = await Promise.all([
        fetchLocalNodeHealth(normalized).catch(() => null),
        fetchLocalNodeRounds(normalized),
      ]);
      const saved = saveLocalNodeUrl(normalized);
      setLocalNodeUrl(saved);
      setLocalNodeDraft(saved);
      setLocalHealth(health);
      setLocalRounds(Array.isArray(roundsRes?.rounds) ? roundsRes.rounds : []);
    } catch (err) {
      setLocalHealth(null);
      setLocalRounds([]);
      if (!silent) {
        setLocalNodeError(
          err?.message || 'Could not reach the Local / Tailnet Tape node. Make sure tape_local.py is running.',
        );
      }
    } finally {
      setLocalNodeLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isSourceGame || !localNodeUrl) return;
    connectLocalNode(localNodeUrl, { silent: true });
  }, [isSourceGame, localNodeUrl, connectLocalNode]);

  // Restore 3D viewer from ?study=... or ?map=... on reload, direct open-book link, or browser Forward once maps load
  useEffect(() => {
    if (!activeTargetParam || viewerTarget) return undefined;
    if (dismissedStudyRef.current === activeTargetParam) return undefined;
    const initialRound = roundParam != null && roundParam !== '' && Number.isFinite(Number(roundParam))
      ? Math.max(0, Number(roundParam))
      : null;
    const initialTimeSec = timeParam != null && timeParam !== '' && Number.isFinite(Number(timeParam))
      ? Math.max(0, Number(timeParam))
      : null;
    const initialClipIndex = clipParam != null && clipParam !== '' && Number.isFinite(Number(clipParam))
      ? Math.max(0, Number(clipParam))
      : null;
    const initialLens = lensParam || null;
    if (isSourceGame) {
      if (mapParam && !studyParam) {
        const cloudMap = maps.find((item) => item.map_id === mapParam.toLowerCase());
        if (cloudMap || localNodeUrl) {
          setViewerTarget({
            mapMeta: cloudMap || { map_id: mapParam, display_name: mapParam },
            matchId: null,
            isCloudMatch: Boolean(cloudMap),
            initialClip: null,
            initialMode: 'round',
            initialRound: null,
            initialTimeSec: null,
          });
        }
        return undefined;
      }
      const matched = matches.find((m) => m.public_id === studyParam || m.match_id === studyParam);
      if (matched) {
        const mapKey = (matched.map_id || '').toLowerCase();
        const cloudMap = maps.find((item) => item.map_id === mapKey);
        setViewerTarget({
          mapMeta: cloudMap || { map_id: mapKey || 'source', display_name: matched.map_id || 'Source Map' },
          matchId: matched.has_replay ? matched.match_id : null,
          isCloudMatch: true,
          initialClip: null,
          initialMode: 'round',
          initialRound,
          initialTimeSec,
        });
        return undefined;
      }
      if (!bootstrapFresh && bootLoading) return undefined;
      let active = true;
      getPublicCoachMatch(studyParam, gameId)
        .then((res) => {
          if (!active || !res?.match) return;
          const m = res.match;
          const mKey = (m.map_id || '').toLowerCase();
          setViewerTarget({
            mapMeta: res.map || { map_id: mKey || 'source', display_name: m.map_id || 'Source Map' },
            matchId: m.public_id || m.match_id,
            isCloudMatch: true,
            initialClip: null,
            initialMode: 'round',
            initialRound,
            initialTimeSec,
          });
        })
        .catch(() => {
          if (!active) return;
          if (localNodeUrl) {
            setViewerTarget({
              mapMeta: { map_id: studyParam, display_name: studyParam },
              matchId: studyParam,
              isCloudMatch: false,
              initialClip: null,
              initialMode: 'round',
              initialRound,
              initialTimeSec,
            });
          } else {
            rejectViewerTarget('Could not find that 3D replay.');
          }
        });
      return () => {
        active = false;
      };
    }
    if (!maps.length && !bootstrapFresh && (bootLoading || !studyParam)) return undefined;
    if (mapParam && !studyParam) {
      const mapMeta = maps.find((item) => item.map_id === mapParam.toLowerCase());
      if (mapMeta) {
        setViewerTarget({
          mapMeta,
          matchId: null,
          initialClip: null,
          initialMode: 'lab',
          initialThrowId: throwParam || null,
        });
      } else if (bootstrapFresh) {
        rejectViewerTarget(`3D map package for "${formatMapTitle(mapParam)}" is not installed yet.`);
      }
      return undefined;
    }
    const matched = matches.find((m) => m.public_id === studyParam || m.match_id === studyParam);
    if (matched) {
      const mapMeta = maps.find((item) => item.map_id === (matched.map_id || '').toLowerCase());
      if (mapMeta) {
        setViewerTarget({
          mapMeta,
          matchId: matched.has_replay ? matched.match_id : null,
          initialClip: null,
          initialMode: modeParam === 'round' || modeParam === 'lab' ? modeParam : 'study',
          initialRound,
          initialTimeSec,
          initialClipIndex,
          initialLens,
        });
      } else if (bootstrapFresh) {
        rejectViewerTarget(`3D map package for "${formatMapTitle(matched.map_id)}" is not installed yet.`);
      }
      return undefined;
    }
    const mapMeta = maps.find((item) => item.map_id === studyParam.toLowerCase());
    if (mapMeta) {
      setViewerTarget({
        mapMeta,
        matchId: null,
        initialClip: null,
        initialMode: 'lab',
        initialThrowId: throwParam || null,
      });
      return undefined;
    }
    if (!bootstrapFresh && bootLoading) return undefined;
    let active = true;
    getPublicCoachMatch(studyParam, gameId)
      .then((res) => {
        if (!active) return;
        if (!res?.match) {
          rejectViewerTarget('Could not find that 3D replay.');
          return;
        }
        if (!res.map) {
          rejectViewerTarget(`3D map package for "${formatMapTitle(res.match.map_id)}" is not installed yet.`);
          return;
        }
        setViewerTarget({
          mapMeta: res.map,
          matchId: res.match.public_id || res.match.match_id,
          initialClip: null,
          initialMode: modeParam === 'round' || modeParam === 'lab' ? modeParam : 'study',
          initialRound,
          initialTimeSec,
          initialClipIndex,
          initialLens,
        });
      })
      .catch(() => {
        if (active) rejectViewerTarget('Could not find that 3D replay.');
      });
    return () => {
      active = false;
    };
  }, [activeTargetParam, studyParam, mapParam, modeParam, roundParam, timeParam, clipParam, lensParam, throwParam, viewerTarget, maps, matches, bootstrapFresh, bootLoading, gameId, isSourceGame, localNodeUrl, rejectViewerTarget]);

  const loadBootstrap = useCallback(
    async (activeGame = gameId) => {
      const hasWarm = Boolean(isOwnerView && userId && readBootstrapCache(userId, activeGame));
      if (!hasWarm) setBootLoading(true);
      setBootError('');
      try {
        if (!isOwnerView) {
          const pub = await getPublicCoachBootstrap(activeGame, playerParam);
          if (activeGameRef.current !== activeGame) return;
          setProfile(null);
          setPublicProfile(pub.player_profile || (playerParam ? { display_name: playerParam, handle: playerParam, accounts: [] } : null));
          setPublicPeople(Array.isArray(pub.people) ? pub.people : []);
          setMaps(pub.maps || []);
          setMatches((pub.matches || []).map((m) => ({ ...m, match_id: m.public_id || m.match_id })));
          setCues([]);
          setBootstrapFresh(true);
          return;
        }
        setPublicProfile(null);
        let boot = null;
        try {
          const res = await getCoachBootstrap(tokenRef.current, activeGame);
          if (res && Array.isArray(res.matches) && Array.isArray(res.maps)) {
            boot = res;
          }
        } catch {
          boot = null;
        }

        if (!boot) {
          // Fallback to individual endpoints if backend bootstrap route is unavailable
          const [profileRes, mapsRes, matchesRes, cuesRes] = await Promise.all([
            getCoachProfile(tokenRef.current, activeGame).catch(() => null),
            listCoachMaps(tokenRef.current, activeGame),
            listCoachMatches(tokenRef.current, activeGame),
            getCues(tokenRef.current, activeGame),
          ]);
          boot = {
            game_id: activeGame,
            profile: profileRes,
            maps: mapsRes.maps || [],
            matches: matchesRes.matches || [],
            cues: cuesRes || { active_cues_json: [] },
          };
        }

        if (activeGameRef.current !== activeGame) return;
        setProfile(boot.profile || null);
        setMaps(boot.maps || []);
        setMatches(boot.matches || []);
        setCues(boot.cues?.active_cues_json || []);
        setBootstrapFresh(true);
        writeBootstrapCache(userId, activeGame, boot);
      } catch (err) {
        if (activeGameRef.current !== activeGame) return;
        setBootError(err.message || 'Failed to load Tape data');
      } finally {
        if (activeGameRef.current === activeGame) setBootLoading(false);
      }
    },
    [gameId, userId, playerParam, isOwnerView],
  );

  const loadInsights = useCallback(
    async (activeGame = gameId) => {
      if (activeGameRef.current !== activeGame) return;
      setInsightsLoading(true);
      setInsightsError('');
      try {
        const ins = await getCoachInsights(tokenRef.current, activeGame);
        if (activeGameRef.current !== activeGame) return;
        setInsights(ins);
      } catch (err) {
        if (activeGameRef.current !== activeGame) return;
        setInsightsError(err.message || 'Could not load insights');
      } finally {
        if (activeGameRef.current === activeGame) setInsightsLoading(false);
      }
    },
    [gameId],
  );

  // Initial load: single fast bootstrap first, then insights in background (never blocks Matches!)
  useEffect(() => {
    setBootstrapFresh(false);
    setPublicPeople([]);
    setHandleBannerDismissed(false);
    pbDirtyRef.current = false;
    const cached = isOwnerView && userId ? readBootstrapCache(userId, gameId) : null;
    if (cached) {
      setProfile(cached.profile || null);
      setMaps(cached.maps || []);
      setMatches(cached.matches || []);
      setCues(cached.cues?.active_cues_json || []);
      setBootLoading(false);
    } else {
      setProfile(null);
      setPublicProfile(null);
      setMaps([]);
      setMatches([]);
      setCues([]);
      setBootLoading(true);
    }
    setInsights(null);
    setInsightsError('');
    setPlaybooks([]);
    setPlaybooksLoaded(false);
    setPlaybooksError('');
    loadBootstrap(gameId);
    if (isOwnerView && !isSourceGame) loadInsights(gameId);
    // Re-run when game, user, or public ?player= profile changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, userId, playerParam, isOwnerView]);

  const showPublicPlayers = isOwnerView && bootstrapFresh && showLibrary && !matches.length;
  useEffect(() => {
    if (!showPublicPlayers) return undefined;
    let current = true;
    getPublicCoachBootstrap(gameId).then(({ people }) => {
      if (current && Array.isArray(people)) setPublicPeople(people);
    }).catch(() => {});
    return () => { current = false; };
  }, [gameId, showPublicPlayers]);

  // Lazy-load playbooks when those tabs open (and playbooks on 3D Maps for saved-throw counts)
  useEffect(() => {
    if (!isOwnerView) return;
    if ((tab === 'playbooks' || tab === 'maps') && !playbooksLoaded && !playbooksError) {
      loadPlaybooks(gameId);
    }
  }, [tab, gameId, isOwnerView, playbooksLoaded, playbooksError, loadPlaybooks]);

  useEffect(() => {
    if (maps.length && !maps.some((m) => m.map_id === pbMapId)) {
      pbDirtyRef.current = false;
      setPbMapId(maps[0].map_id);
    }
  }, [maps, pbMapId]);

  useEffect(() => {
    if (pbDirtyRef.current) return;
    const existing = playbooks.find((p) => p.map_id === pbMapId && p.side === pbSide);
    setPbNotes(existing?.plan_json?.notes || '');
  }, [playbooks, pbMapId, pbSide]);

  async function processUploadedFiles(files) {
    if (!files.length) return;
    setUploading(true);
    setBootError('');
    setNotice('');
    try {
      let okCount = 0;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        setNotice(`Uploading & analyzing ${i + 1}/${files.length}: ${file.name}…`);
        const done = await uploadParsedReplayFile(tokenRef.current, file, { gameId });
        try {
          await analyzeCoachMatch(tokenRef.current, done.match_id, gameId);
          clearCoachBridgeCache(done.match_id);
        } catch {
          // Analysis can be retried via Analyze All if needed.
        }
        okCount += 1;
      }
      setNotice(
        okCount === 1
          ? 'Uploaded & analyzed 1 replay — ready for Fight Study & 3D.'
          : `Uploaded & analyzed ${okCount} replays — Fight Study, Reels & Trends are ready.`,
      );
      await Promise.all([loadBootstrap(gameId), ...(!isSourceGame ? [loadInsights(gameId)] : [])]);
    } catch (err) {
      setBootError(err.message || 'Replay upload failed');
    } finally {
      setUploading(false);
    }
  }

  async function handleFileUpload(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await processUploadedFiles(files);
  }

  function handleAnalyzeQueued() {
    return analyzeMatches(matches.filter((m) => m.has_replay && m.analysis_status !== 'ready'));
  }

  async function analyzeMatches(queued) {
    if (!queued.length) return;
    setAnalyzingAll(true);
    setBootError('');
    setNotice('');
    try {
      for (let i = 0; i < queued.length; i += 1) {
        setNotice(`Analyzing ${i + 1}/${queued.length} (${formatMapTitle(queued[i].map_id)})…`);
        await analyzeCoachMatch(tokenRef.current, queued[i].match_id, gameId);
        clearCoachBridgeCache(queued[i].match_id);
      }
      setNotice(`Analyzed ${queued.length} match${queued.length === 1 ? '' : 'es'} — ready to study.`);
      await Promise.all([loadBootstrap(gameId), ...(!isSourceGame ? [loadInsights(gameId)] : [])]);
    } catch (err) {
      setBootError(err.message || 'Analysis failed');
    } finally {
      setAnalyzingAll(false);
    }
  }

  async function handleTogglePin(match) {
    if (busyPinId === match.match_id) return;
    const targetGame = gameId;
    setBusyPinId(match.match_id);
    setBootError('');
    const nextPinned = !match.replay_pinned;
    // Optimistic local state update (no blocking reload!)
    setMatches((prev) =>
      prev.map((m) => (m.match_id === match.match_id ? { ...m, replay_pinned: nextPinned } : m)),
    );
    try {
      await pinCoachReplay(tokenRef.current, match.match_id, nextPinned, targetGame);
      patchCachedMatch(userId, targetGame, match.match_id, { replay_pinned: nextPinned });
    } catch (err) {
      if (activeGameRef.current === targetGame) {
        setMatches((prev) =>
          prev.map((m) => (m.match_id === match.match_id ? { ...m, replay_pinned: !nextPinned } : m)),
        );
        setBootError(err.message || 'Could not update pin');
      }
    } finally {
      setBusyPinId((cur) => (cur === match.match_id ? null : cur));
    }
  }

  const linkedAccounts = useMemo(() => {
    if (Array.isArray(profile?.accounts) && profile.accounts.length) return profile.accounts;
    if (profile?.handle) return [{ handle: profile.handle, label: 'Main' }];
    return [];
  }, [profile]);

  async function persistAccounts(nextAccounts, noticeMsg) {
    setSavingHandle(true);
    setBootError('');
    try {
      const updated = await saveCoachProfile(tokenRef.current, {
        gameId,
        handle: nextAccounts[0]?.handle || '',
        accounts: nextAccounts,
        region: profile?.region || '',
        primaryRole: profile?.primary_role || '',
        primaryAgents: profile?.primary_agents || [],
        cueSettings: profile?.cue_settings || {},
      });
      setProfile(updated);
      const cached = readBootstrapCache(userId, gameId);
      if (cached) writeBootstrapCache(userId, gameId, { ...cached, profile: updated });
      if (!updated.handle) setHandleBannerDismissed(true);
      setNotice(noticeMsg || `Linked ${updated.accounts?.length || 0} ${gameId.toUpperCase()} account(s).`);
      return updated;
    } catch (err) {
      setBootError(err.message || 'Could not update game accounts');
      return null;
    } finally {
      setSavingHandle(false);
    }
  }

  async function handleSaveHandle(e) {
    e.preventDefault();
    const raw = handleDraft.trim();
    if (!raw) {
      if (!linkedAccounts.length) {
        setEditingHandle(false);
        setHandleBannerDismissed(true);
        return;
      }
      setEditingHandle(false);
      return;
    }
    const lbl = accountLabelDraft.trim() || (linkedAccounts.length === 0 ? 'Main' : 'Alt');
    const existsIdx = linkedAccounts.findIndex((a) => a.handle.toLowerCase() === raw.toLowerCase());
    const nextAccounts =
      existsIdx >= 0
        ? linkedAccounts.map((a, i) => (i === existsIdx ? { handle: raw, label: lbl || a.label } : a))
        : [...linkedAccounts, { handle: raw, label: lbl }];
    const saved = await persistAccounts(
      nextAccounts,
      `Linked ${raw} — replays from any of your ${nextAccounts.length} account${nextAccounts.length === 1 ? '' : 's'} will lock onto your POV.`,
    );
    if (saved) {
      setHandleDraft('');
      setAccountLabelDraft('');
      if (linkedAccounts.length === 0) setEditingHandle(false);
    }
  }

  async function handleRemoveAccount(handleToRemove) {
    const nextAccounts = linkedAccounts.filter((a) => a.handle.toLowerCase() !== handleToRemove.toLowerCase());
    await persistAccounts(
      nextAccounts,
      nextAccounts.length
        ? `Removed ${handleToRemove}. Active primary: ${nextAccounts[0].handle}.`
        : 'Removed game account.',
    );
  }

  async function handlePromoteAccount(handleToPromote) {
    const target = linkedAccounts.find((a) => a.handle.toLowerCase() === handleToPromote.toLowerCase());
    if (!target) return;
    const rest = linkedAccounts.filter((a) => a.handle.toLowerCase() !== handleToPromote.toLowerCase());
    await persistAccounts([target, ...rest], `${target.handle} is now your primary ${gameId.toUpperCase()} account.`);
  }

  async function persistCues(nextCues) {
    if (!bootstrapFresh) return;
    const targetGame = gameId;
    const prevCues = cues;
    setCues(nextCues);
    try {
      const saved = await saveCues(tokenRef.current, { gameId: targetGame, activeCues: nextCues });
      const finalCues = saved.active_cues_json || nextCues;
      const cached = readBootstrapCache(userId, targetGame);
      if (cached) {
        writeBootstrapCache(userId, targetGame, {
          ...cached,
          cues: { ...cached.cues, active_cues_json: finalCues },
        });
      }
      if (activeGameRef.current !== targetGame) return;
      setCues(finalCues);
    } catch (err) {
      if (activeGameRef.current !== targetGame) return;
      setCues(prevCues);
      setBootError(err.message || 'Could not save cues');
    }
  }

  async function handleAddCue(e) {
    e.preventDefault();
    if (!bootstrapFresh) return;
    const text = cueInput.trim();
    if (!text) return;
    setCueInput('');
    await persistCues([...cues, { text, done: false }]);
  }

  async function handleSavePlaybook(e) {
    e.preventDefault();
    if (!playbooksLoaded || playbooksError) return;
    setBootError('');
    setNotice('');
    try {
      // Re-fetch latest playbook before PUT so lineups saved in 3D Flash Lab are never overwritten
      const latest = await listPlaybooks(tokenRef.current, gameId, pbMapId);
      const existing = (latest.playbooks || []).find((p) => p.map_id === pbMapId && p.side === pbSide);
      const saved = await savePlaybook(tokenRef.current, pbMapId, pbSide, {
        gameId,
        planJson: { ...existing?.plan_json, notes: pbNotes },
        savedThrowsJson: existing?.saved_throws_json || [],
      });
      pbDirtyRef.current = false;
      setPlaybooks((prev) => {
        const rest = prev.filter((p) => !(p.map_id === pbMapId && p.side === pbSide));
        return [...rest, saved];
      });
      setNotice(`Saved ${formatMapTitle(pbMapId)} (${pbSide}) playbook`);
    } catch (err) {
      setBootError(err.message || 'Could not save playbook');
    }
  }

  async function copyShareUrl(url) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        return true;
      }
    } catch {
      // Clipboard API may be blocked on insecure origins or background tabs.
    }
    return false;
  }

  function publicMatchId(matchId) {
    return matches.find((m) => m.match_id === matchId)?.public_id || matchId;
  }

  async function handleToggleVisibility(match) {
    if (busyVisibilityId === match.match_id) return;
    const targetGame = gameId;
    setBusyVisibilityId(match.match_id);
    setBootError('');
    const nextPublic = match.is_public === false;
    setMatches((prev) =>
      prev.map((m) => (m.match_id === match.match_id ? { ...m, is_public: nextPublic } : m)),
    );
    try {
      await setCoachMatchVisibility(tokenRef.current, match.match_id, nextPublic, targetGame);
      patchCachedMatch(userId, targetGame, match.match_id, { is_public: nextPublic });
      if (!nextPublic) {
        setActiveShare((cur) => (cur?.matchId === match.match_id ? null : cur));
      }
      if (activeGameRef.current === targetGame) {
        const label = formatMapTitle(match.map_id);
        setNotice(
          nextPublic
            ? `${label} is now public — visible on your profile and shareable links.`
            : `${label} is now private — hidden from public profiles and Open Book.`,
        );
      }
    } catch (err) {
      if (activeGameRef.current === targetGame) {
        setMatches((prev) =>
          prev.map((m) => (m.match_id === match.match_id ? { ...m, is_public: !nextPublic } : m)),
        );
        setBootError(err.message || 'Could not update replay visibility');
      }
    } finally {
      setBusyVisibilityId((cur) => (cur === match.match_id ? null : cur));
    }
  }

  async function buildAndCopyShareLink(
    matchId,
    { mode = 'study', round = null, t = null, clip = null, lens = null, label = '', showBanner = true } = {},
  ) {
    let published = false;
    const targetGame = gameId;
    const targetMatch = matches.find((m) => m.match_id === matchId);
    if (isOwnerView && targetMatch && targetMatch.is_public === false) {
      await setCoachMatchVisibility(tokenRef.current, matchId, true, targetGame);
      published = true;
      patchCachedMatch(userId, targetGame, matchId, { is_public: true });
      if (activeGameRef.current === targetGame) {
        setMatches((prev) =>
          prev.map((m) => (m.match_id === matchId ? { ...m, is_public: true } : m)),
        );
      }
    }
    const params = new URLSearchParams();
    if (gameId !== 'valorant') params.set('game', gameId);
    params.set('study', publicMatchId(matchId));
    const effectiveMode = isSourceGame ? 'round' : mode;
    if (effectiveMode === 'study' || effectiveMode === 'round' || effectiveMode === 'lab') {
      params.set('mode', effectiveMode);
    }
    if (round != null && Number.isFinite(Number(round))) params.set('round', String(Math.max(0, Number(round))));
    if (t != null && Number.isFinite(Number(t))) params.set('t', String(Number(Number(t).toFixed(2))));
    if (effectiveMode === 'study' && clip != null && Number.isFinite(Number(clip))) {
      params.set('clip', String(Math.max(0, Number(clip))));
    }
    if (effectiveMode === 'study' && lens && lens !== 'watch') params.set('lens', String(lens));
    const url = `${window.location.origin}/tape/public?${params.toString()}`;
    const copied = await copyShareUrl(url);
    if (showBanner) {
      setActiveShare({ matchId, label: label || matchId, url, copied });
    }
    return { url, copied, published };
  }

  async function handleShareMatch(match) {
    setSharingMatchId(match.match_id);
    setBootError('');
    try {
      const label = `${formatMapTitle(match.map_id)}${match.agent ? ` (${match.agent})` : ''}`;
      const { copied, published } = await buildAndCopyShareLink(match.match_id, {
        mode: isSourceGame ? 'round' : 'study',
        label,
      });
      setNotice(
        copied
          ? published
            ? `Made ${label} public & copied link. Anyone with the link can watch.`
            : `Link copied for ${label}. Anyone with the link can watch.`
          : 'Select and copy the replay link below.',
      );
    } catch (err) {
      setBootError(err.message || 'Could not copy replay link');
    } finally {
      setSharingMatchId(null);
    }
  }

  async function handleShareProfile() {
    const usernameSlug = String(
      (playerParam ? publicProfile?.username : profile?.username) ||
        (pathHandleMatch ? pathHandleMatch[1].toLowerCase() : ''),
    )
      .trim()
      .replace(/^@+/, '');
    const personKey = String(
      playerParam || profile?.handle || publicProfile?.handle || '',
    ).trim();
    const params = new URLSearchParams();
    if (!usernameSlug && personKey) params.set('player', personKey);
    if (gameId !== 'valorant') params.set('game', gameId);
    const qs = params.toString();
    const basePath = usernameSlug ? `/tape/@${encodeURIComponent(usernameSlug)}` : '/tape';
    const url = `${window.location.origin}${basePath}${qs ? `?${qs}` : ''}`;
    const copied = await copyShareUrl(url);
    const label = usernameSlug ? `@${usernameSlug}` : personKey || 'Open Book';
    setActiveShare({
      matchId: '__profile__',
      label: `${label}'s Tape profile`,
      url,
      copied,
    });
    const playableMatches = matches.filter((m) => m.has_replay);
    const publicCount = playableMatches.filter((m) => m.is_public !== false).length;
    const privateCount = playableMatches.length - publicCount;
    const visibilityNote = isOwnerView && playableMatches.length > 0
      ? publicCount === 0
        ? ` No replays are public yet (${privateCount} private) — click Public on any match to show it on your profile.`
        : privateCount > 0
          ? ` ${publicCount} public ${publicCount === 1 ? 'replay' : 'replays'} visible (${privateCount} private stay hidden).`
          : ` ${publicCount} public ${publicCount === 1 ? 'replay' : 'replays'} visible.`
      : '';
    setNotice(
      copied
        ? `Profile link copied. Anyone can watch ${label}’s public replays.${visibilityNote}`
        : `Select and copy the profile link below.${visibilityNote}`,
    );
  }

  function warm3D(mapMeta, matchId = null, replaySha256 = null) {
    loadViewerChunk().catch(() => {});
    prefetchCoach3DSession({
      token: tokenRef.current,
      gameId,
      maps,
      mapMeta,
      matchId,
      replaySha256,
    });
  }

  function enter3D({
    mapMeta,
    matchId = null,
    isCloudMatch = true,
    initialClip = null,
    initialMode = 'round',
    initialRound = null,
    initialThrowId = null,
    initialLens = null,
    replaySha256 = null,
  }) {
    if (isCloudMatch) {
      warm3D(mapMeta, matchId, replaySha256);
    } else {
      loadViewerChunk().catch(() => {});
    }
    const cleanRound = initialRound != null && Number.isFinite(Number(initialRound)) ? Math.max(0, Number(initialRound)) : null;
    dismissedStudyRef.current = null;
    pushedStudyRef.current = true;
    setViewerTarget({ mapMeta, matchId, isCloudMatch, initialClip, initialMode, initialRound: cleanRound, initialThrowId, initialLens });
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (matchId) {
          next.set('study', isCloudMatch ? publicMatchId(matchId) : matchId);
          next.delete('map');
        } else {
          next.set('map', mapMeta.map_id);
          next.delete('study');
        }
        next.set('mode', initialMode);
        if (cleanRound != null) next.set('round', String(cleanRound));
        else next.delete('round');
        next.delete('t');
        next.delete('clip');
        if (initialLens) next.set('lens', initialLens);
        else next.delete('lens');
        if (initialThrowId) next.set('throw', initialThrowId);
        else next.delete('throw');
        return next;
      },
      { replace: false },
    );
  }

  function openMatchIn3D(match, mode = 'study', round = null) {
    const mapKey = (match.map_id || '').toLowerCase();
    const mapMeta = maps.find((m) => m.map_id === mapKey);
    if (!mapMeta && !isSourceGame) {
      setBootError(`3D map package for "${formatMapTitle(match.map_id)}" is not installed yet.`);
      return;
    }
    const fullMatch = matches.find((m) => m.match_id === match.match_id) || match;
    enter3D({
      mapMeta: mapMeta || { map_id: mapKey || 'source', display_name: match.map_id || 'Source Map' },
      matchId: fullMatch.has_replay ? fullMatch.match_id : null,
      isCloudMatch: true,
      initialClip: null,
      initialMode: isSourceGame ? 'round' : mode,
      initialRound: round,
      replaySha256: fullMatch.replay_sha256 || null,
    });
  }

  function openReelClip(clip, tag, lens = REEL_LENS[tag]) {
    const mapKey = (clip.map_id || '').toLowerCase();
    const mapMeta = maps.find((m) => m.map_id === mapKey);
    if (!mapMeta) {
      setBootError(`3D map package for "${formatMapTitle(clip.map_id)}" is not installed yet.`);
      return;
    }
    const matched = matches.find((m) => m.match_id === clip.match_id);
    enter3D({
      mapMeta,
      matchId: clip.match_id,
      initialClip: clip,
      initialMode: 'study',
      initialLens: lens || null,
      replaySha256: matched?.replay_sha256 || null,
    });
  }

  function openMapFlashLab(mapMeta, throwId = null) {
    enter3D({
      mapMeta,
      matchId: null,
      initialClip: null,
      initialMode: 'lab',
      initialThrowId: throwId,
    });
  }

  function handleTouchStart(e) {
    if (!habitView || e.touches.length !== 1) return;
    if (e.target.closest('.loop-sheet, .loop-frame, .coach-clip-carousel, .coach-trends-table-wrap, .coach-tabs, .coach-people-strip, input, textarea, select')) {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }

  function handleTouchEnd(e) {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) < 68 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    const idx = TAB_ORDER.indexOf(tab);
    if (idx < 0) return;
    if (dx < 0 && idx < TAB_ORDER.length - 1) setTab(TAB_ORDER[idx + 1]);
    if (dx > 0 && idx > 0) setTab(TAB_ORDER[idx - 1]);
  }

  const savedThrowsByMap = useMemo(() => {
    const counts = {};
    for (const pb of playbooks) {
      const n = Array.isArray(pb.saved_throws_json) ? pb.saved_throws_json.length : 0;
      counts[pb.map_id] = (counts[pb.map_id] || 0) + n;
    }
    return counts;
  }, [playbooks]);

  const sessionPulse = useMemo(() => {
    const ready = matches.filter((m) => m.analysis_status === 'ready' && m.study_summary_json);
    if (!ready.length) return null;
    const avgHs =
      Math.round((ready.reduce((acc, m) => acc + Number(m.study_summary_json.headshot_pct || 0), 0) / ready.length) * 10) / 10;
    const avgMv =
      Math.round((ready.reduce((acc, m) => acc + Number(m.study_summary_json.moving_shot_pct || 0), 0) / ready.length) * 10) / 10;
    const playable = ready.filter((m) => m.has_replay);
    const installedIds = !isSourceGame && maps.length ? new Set(maps.map((m) => String(m.map_id || '').toLowerCase())) : null;
    const playableInstalled = installedIds ? playable.filter((m) => installedIds.has(String(m.map_id || '').toLowerCase())) : playable;
    const focusPool = playableInstalled.length ? playableInstalled : playable;
    const topFocus =
      focusPool
        .slice()
        .sort(
          (a, b) =>
            Number(b.study_summary_json.moving_shot_pct || 0) - Number(a.study_summary_json.moving_shot_pct || 0),
        )[0] || null;
    return { count: ready.length, avgHs, avgMv, topFocus };
  }, [matches, maps, isSourceGame]);

  const sourceRounds = useMemo(() => {
    if (!isSourceGame) return [];
    return localRounds.filter((r) => {
      const g = String(r?.game || 'csgo').toLowerCase();
      return g === gameId;
    });
  }, [isSourceGame, localRounds, gameId]);

  const sourceMaps = useMemo(() => {
    if (!isSourceGame) return [];
    const list = localHealth?.maps?.[gameId];
    return Array.isArray(list) ? list : [];
  }, [isSourceGame, localHealth, gameId]);

  const recordingsByMap = useMemo(() => {
    const byMap = new Map();
    const newestFirst = matches
      .filter((m) => m.has_replay && m.map_id)
      .sort((a, b) => String(b.played_at || '').localeCompare(String(a.played_at || '')));
    for (const m of newestFirst) {
      const key = m.map_id.toLowerCase();
      byMap.set(key, [...(byMap.get(key) || []), m]);
    }
    return byMap;
  }, [matches]);

  const missingRecordingMaps = useMemo(() => {
    const installed = new Set(maps.map((m) => m.map_id));
    return [...recordingsByMap.entries()]
      .filter(([mapId]) => !installed.has(mapId))
      .map(([mapId, list]) => [mapId, list.length]);
  }, [maps, recordingsByMap]);

  if (viewerTarget) {
    return (
      <div className="coach-shell">
        <Suspense fallback={<div className="coach-viewer-loading">Opening 3D engine…</div>}>
          <CoachViewer3D
            notesApi={matchNotesApi}
            token={token}
            maps={maps}
            matches={matches}
            mapMeta={viewerTarget.mapMeta}
            matchId={viewerTarget.matchId}
            initialClip={viewerTarget.initialClip || null}
            initialMode={viewerTarget.initialMode || null}
            initialRound={viewerTarget.initialRound ?? null}
            initialTimeSec={viewerTarget.initialTimeSec ?? null}
            initialClipIndex={viewerTarget.initialClipIndex ?? null}
            initialLens={viewerTarget.initialLens || null}
            initialThrowId={viewerTarget.initialThrowId || null}
            gameId={gameId}
            isCloudMatch={viewerTarget.isCloudMatch !== false}
            localNodeUrl={localNodeUrl}
            onSelectRecording={(row) => {
              if (!row?.id) return;
              setViewerTarget({
                mapMeta: { map_id: row.map || row.id, display_name: row.map || row.id },
                matchId: row.id,
                isCloudMatch: false,
                initialClip: null,
                initialMode: 'round',
                initialRound: row.round ?? 0,
                initialTimeSec: null,
              });
              setSearchParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  for (const key of VIEWER_PARAM_KEYS) next.delete(key);
                  next.set('study', row.id);
                  next.set('mode', 'round');
                  if (Number.isFinite(Number(row.round)) && Number(row.round) > 0) next.set('round', String(Number(row.round)));
                  return next;
                },
                { replace: true },
              );
            }}
            onRecordingChanged={(row) => {
              if (!row?.id) return;
              setSearchParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  const currentId = next.get('study');
                  const targetId = !isSourceGame && row.id === viewerTarget.matchId && currentId ? currentId : row.id;
                  const recordingChanged = currentId !== targetId || Number(next.get('round')) !== Number(row.round);
                  next.set('study', targetId);
                  next.delete('map');
                  next.delete('replay');
                  if (row.mode) next.set('mode', row.mode);
                  if (recordingChanged || row.mode) {
                    next.delete('t');
                    next.delete('clip');
                    next.delete('lens');
                    next.delete('throw');
                  }
                  if (Number.isFinite(Number(row.round)) && (!isSourceGame || Number(row.round) > 0)) next.set('round', String(Number(row.round)));
                  else next.delete('round');
                  return next;
                },
                { replace: true },
              );
            }}
            onShareClip={
              viewerTarget.matchId && (!isSourceGame || viewerTarget.isCloudMatch !== false)
                ? async ({ round, t, mode, clip, lens }) =>
                    buildAndCopyShareLink(viewerTarget.matchId, {
                      mode: isSourceGame ? 'round' : mode || 'study',
                      round,
                      t,
                      clip,
                      lens,
                      label: formatMapTitle(viewerTarget.mapMeta?.map_id || ''),
                      showBanner: false,
                    })
                : null
            }
            onBack={() => {
              dismissedStudyRef.current = activeTargetParam || '__closing__';
              setViewerTarget(null);
              if (pushedStudyRef.current) {
                pushedStudyRef.current = false;
                navigate(-1);
              } else {
                setSearchParams(
                  (prev) => {
                    const next = new URLSearchParams(prev);
                    for (const key of VIEWER_PARAM_KEYS) next.delete(key);
                    return next;
                  },
                  { replace: true },
                );
              }
            }}
          />
        </Suspense>
      </div>
    );
  }

  const libraryFailed = !bootstrapFresh && !bootLoading && Boolean(bootError);
  const publicTab = { id: 'public', label: 'Public replays', icon: Film, href: publicLibraryHref };
  const playableOwnerMatches = isOwnerView ? matches.filter((m) => m.has_replay) : [];
  const ownerPublicCount = playableOwnerMatches.filter((m) => m.is_public !== false).length;
  const ownerPrivateCount = playableOwnerMatches.length - ownerPublicCount;
  const subviewParent = habitView ? SUBVIEW_PARENT[tab] || null : null;
  const activeNavTab = subviewParent ? subviewParent.tab : tab;
  const tabsConfig = isSourceGame
    ? [
        {
          id: 'matches',
          label: `${gameId === 'csgo' ? 'CS:GO' : 'CS2'} Replays`,
          count: matches.length + sourceRounds.length,
          icon: Play,
        },
        ...(isOwnerView ? [publicTab] : []),
      ]
    : isOwnerView
      ? [
          { id: 'today', label: 'Today' },
          { id: 'review', label: 'Review' },
          { id: 'week', label: 'Week' },
          { id: 'matches', label: 'Matches', count: matches.length, hideCountFromLabel: true },
          { id: 'lab', label: 'Lab' },
        ]
      : [
          { id: 'matches', label: 'Replays', count: matches.length, icon: Play },
          { id: 'maps', label: '3D Maps', count: maps.length, icon: Compass },
        ];

  const playbookMapOptions = maps.length
    ? maps.map((m) => m.map_id)
    : gameId === 'valorant'
      ? ['abyss', 'bind', 'lotus', 'summit']
      : [];

  const signInHref = `/account?next=${encodeURIComponent(location.pathname + location.search)}`;
  const showHandleEditor =
    isOwnerView && (editingHandle || (!handleBannerDismissed && bootstrapFresh && profile && !profile.handle));

  return (
    <div className="commons-theme coach-shell" onTouchStart={handleTouchStart} onTouchEnd={handleTouchEnd}>
      <SiteHeader
        product="Tape"
        to="/tape"
        icon={<TapeMark />}
      >
        {isOwnerView ? (
          <>
            <button
              type="button"
              className={`coach-header-handle${bootstrapFresh && profile && !linkedAccounts.length ? ' is-missing' : ''}`}
              aria-expanded={showHandleEditor}
              title="Manage your linked game accounts for this Cozy Commons profile"
              onClick={() => {
                if (showHandleEditor && !editingHandle) {
                  handleInputRef.current?.focus();
                  return;
                }
                if (!editingHandle) {
                  setHandleDraft('');
                  setAccountLabelDraft('');
                }
                setEditingHandle((prev) => !prev);
              }}
            >
              <User size={13} />
              <span>
                {linkedAccounts.length
                  ? `${linkedAccounts[0].handle}${linkedAccounts.length > 1 ? ` +${linkedAccounts.length - 1}` : ''}`
                  : isSourceGame
                    ? 'Set Steam ID'
                    : 'Set Riot ID'}
              </span>
              <Edit3 size={11} />
            </button>
            <button
              type="button"
              className="coach-btn coach-btn-sm"
              title="Copy your public Tape profile link to share all your matches & 3D replays"
              disabled={!profile?.username && !profile?.handle}
              onClick={handleShareProfile}
            >
              <Share2 size={13} />
              <span>Share Profile</span>
            </button>
            {habitView && (
              <Link to={publicLibraryHref} className="coach-btn coach-btn-sm">Public replays</Link>
            )}
            <Link to={`/tape/cue?game=${encodeURIComponent(gameId)}`} className="coach-btn coach-btn-sm">
              <StickyNote size={14} />
              <span>Sticky Note</span>
            </Link>
          </>
        ) : (
          isSignedIn ? (
            <Link to={`/tape${gameQuery}`} className="coach-btn coach-btn-sm">
              My Tape
            </Link>
          ) : null
        )}
      </SiteHeader>

      <main className="coach-container">
        {playerParam && (
          <section className="coach-handle-banner coach-person-banner" aria-label="Shared player profile">
            <div className="coach-person-banner-main">
              <div className="coach-person-avatar is-lg" aria-hidden="true">
                {publicProfile?.avatar_url ? (
                  <img src={publicProfile.avatar_url} alt="" />
                ) : (
                  (publicProfile?.display_name || playerParam).slice(0, 1).toUpperCase()
                )}
              </div>
              <div>
                <strong>
                  {publicProfile?.display_name || playerParam}
                  {publicProfile?.username ? (
                    <span className="coach-muted" style={{ fontWeight: 500, marginLeft: 8 }}>
                      @{publicProfile.username}
                    </span>
                  ) : null}
                </strong>
                <div className="coach-meta" aria-live="polite">
                  Cozy Commons · {gameId.toUpperCase()} ·{' '}
                  {bootstrapFresh
                    ? `${matches.length} playable ${matches.length === 1 ? 'match' : 'matches'}`
                    : libraryFailed ? 'Recordings unavailable' : 'Loading recordings…'}
                </div>
                {Array.isArray(publicProfile?.accounts) && publicProfile.accounts.length > 0 && (
                  <div className="coach-accounts-list" style={{ marginTop: 6 }}>
                    {publicProfile.accounts.map((acc) => (
                      <span key={acc.handle} className="coach-account-pill">
                        {acc.handle}
                        {acc.label ? <small>{acc.label}</small> : null}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="coach-row-actions">
              <button type="button" className="coach-btn coach-btn-sm" onClick={handleShareProfile}>
                <Share2 size={13} />
                Copy Profile Link
              </button>
              <Link to={publicLibraryHref} className="coach-btn coach-btn-sm">
                All Players
              </Link>
            </div>
          </section>
        )}

        {(!isOwnerView || showPublicPlayers) && !playerParam && publicPeople.length > 0 && (
          <section className="coach-people-strip" aria-label="Cozy Commons players">
            <span className="coach-people-label">{isOwnerView ? 'Public players' : 'Players'}</span>
            <div className="coach-people-list">
              {publicPeople.map((person) => {
                const target = person.display_name || person.handle;
                const PersonLink = person.username || person.handle ? Link : 'span';
                const gameQs = gameId !== 'valorant' ? `game=${encodeURIComponent(gameId)}` : '';
                const href = person.username
                  ? `/tape/@${encodeURIComponent(person.username)}${gameQs ? `?${gameQs}` : ''}`
                  : person.handle
                    ? `/tape?player=${encodeURIComponent(person.handle)}${gameQs ? `&${gameQs}` : ''}`
                    : undefined;
                const acctCount = Array.isArray(person.accounts) ? person.accounts.length : 0;
                return (
                  <PersonLink
                    key={person.username || person.handle || target}
                    to={href}
                    className="coach-person-pill"
                  >
                    <span className="coach-person-avatar" aria-hidden="true">
                      {target.slice(0, 1).toUpperCase()}
                      {person.avatar_url && <img key={person.avatar_url} src={person.avatar_url} alt="" onError={(event) => { event.currentTarget.hidden = true; }} />}
                    </span>
                    <span className="coach-person-pill-text">
                      <strong>{person.display_name}</strong>
                      <small>
                        {person.username ? `@${person.username}` : person.handle || `${person.matches_count} replays`}
                        {acctCount > 1 ? ` +${acctCount - 1}` : ''}
                      </small>
                    </span>
                    <span className="coach-tab-badge">{person.matches_count}</span>
                  </PersonLink>
                );
              })}
            </div>
          </section>
        )}

        {showHandleEditor && (
          <section className="coach-handle-banner coach-accounts-drawer">
            <div style={{ flex: '1 1 260px' }}>
              <strong>
                {profile?.display_name ? `${profile.display_name}'s ` : ''}
                {gameId.toUpperCase()} accounts
              </strong>
              <div className="coach-meta">
                Link your main and any alt accounts — replays from any linked Riot ID automatically lock onto your POV.
                {profile?.username ? (
                  <>
                    {' '}
                    Public URL:{' '}
                    <Link to={`/tape/@${encodeURIComponent(profile.username)}${gameQuery}`} style={{ textDecoration: 'underline' }}>
                      /tape/@{profile.username}{gameQuery}
                    </Link>{' '}
                    (<Link to="/account" style={{ textDecoration: 'underline' }}>change handle</Link>)
                  </>
                ) : null}
              </div>
              {linkedAccounts.length > 0 && (
                <div className="coach-accounts-list" style={{ marginTop: 8 }}>
                  {linkedAccounts.map((acc, idx) => (
                    <span key={acc.handle} className={`coach-account-pill${idx === 0 ? ' is-primary' : ''}`}>
                      <span>{acc.handle}</span>
                      {acc.label ? <small>{acc.label}</small> : null}
                      {idx > 0 && (
                        <button
                          type="button"
                          className="coach-account-action"
                          title={`Set ${acc.handle} as primary`}
                          disabled={savingHandle}
                          onClick={() => handlePromoteAccount(acc.handle)}
                        >
                          Primary
                        </button>
                      )}
                      <button
                        type="button"
                        className="coach-account-remove"
                        aria-label={`Remove account ${acc.handle}`}
                        disabled={savingHandle}
                        onClick={() => handleRemoveAccount(acc.handle)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <form onSubmit={handleSaveHandle} className="coach-profile-form">
              <input
                ref={handleInputRef}
                type="text"
                aria-label="Player handle"
                value={handleDraft}
                onChange={(e) => setHandleDraft(e.target.value)}
                placeholder={
                  isSourceGame
                    ? linkedAccounts.length
                      ? 'Add alt Steam name'
                      : 'Steam display name'
                    : linkedAccounts.length
                      ? 'Add alt Riot ID (e.g. smurf#NA1)'
                      : 'Riot ID (e.g. bubbal#ooloo)'
                }
                maxLength={80}
                autoFocus={editingHandle}
              />
              <input
                type="text"
                aria-label="Account label"
                value={accountLabelDraft}
                onChange={(e) => setAccountLabelDraft(e.target.value)}
                placeholder={linkedAccounts.length ? 'Label (Alt)' : 'Label (Main)'}
                maxLength={24}
                style={{ width: 112 }}
              />
              <button type="submit" className="coach-btn coach-btn-sm coach-btn-accent" disabled={savingHandle}>
                <Check size={14} />
                {linkedAccounts.length ? 'Add' : 'Save'}
              </button>
              {editingHandle ? (
                <button type="button" className="coach-btn coach-btn-sm" onClick={() => setEditingHandle(false)}>
                  Done
                </button>
              ) : (
                <button
                  type="button"
                  className="coach-btn coach-btn-sm"
                  onClick={() => setHandleBannerDismissed(true)}
                >
                  Dismiss
                </button>
              )}
            </form>
          </section>
        )}

        <div className="coach-tabs-row">
          <nav className="coach-tabs" aria-label="Tape sections">
            {tabsConfig.map(({ id, label, count, hideCountFromLabel, icon: Icon, href }) => href ? (
              <Link key={id} to={href} className="coach-tab tape-browse-link">
                <Icon size={15} aria-hidden="true" />
                {label}
              </Link>
            ) : (
              <Button
                key={id}
                variant="outline"
                aria-current={tab === id ? 'page' : undefined}
                ref={(node) => {
                  tabRefs.current[id] = node;
                }}
                type="button"
                className={activeNavTab === id ? 'coach-tab is-active' : 'coach-tab'}
                onClick={() => setTab(id)}
              >
                {Icon && <Icon size={15} aria-hidden="true" />}
                <span>{label}</span>
                {typeof count === 'number' && (bootstrapFresh || count > 0) && (
                  <span className="coach-tab-badge" aria-hidden={hideCountFromLabel ? 'true' : undefined}>{count}</span>
                )}
              </Button>
            ))}
          </nav>
          <div className="coach-game-switcher" role="group" aria-label="Game">
            {[
              { id: 'valorant', label: 'VALORANT' },
              { id: 'csgo', label: 'CS:GO' },
              { id: 'cs2', label: 'CS2' },
            ].map((g) => (
              <button
                key={g.id}
                type="button"
                className={gameId === g.id ? 'coach-game-pill is-active' : 'coach-game-pill'}
                aria-pressed={gameId === g.id}
                onClick={() => setGame(g.id)}
              >
                {g.label}
              </button>
            ))}
          </div>
        </div>

        {bootError && (
          <div className="coach-alert coach-alert-error coach-row-actions" role="alert">
            <span>{bootError}</span>
            {libraryFailed && (
              <Button type="button" variant="outline" className="coach-btn coach-btn-sm" onClick={() => loadBootstrap(gameId)}>
                Try again
              </Button>
            )}
          </div>
        )}
        {notice && <div className="coach-alert coach-alert-ok">{notice}</div>}
        {activeShare && (
          <div className="coach-share-banner" role="status">
            <div className="coach-share-banner-copy">
              <strong>{activeShare.label}</strong>
              <input
                ref={shareInputRef}
                type="text"
                readOnly
                aria-label="Direct replay URL"
                value={activeShare.url}
                onFocus={(e) => e.target.select()}
              />
            </div>
            <div className="coach-row-actions">
              <button
                type="button"
                className="coach-btn coach-btn-sm coach-btn-accent"
                onClick={async () => {
                  const ok = await copyShareUrl(activeShare.url);
                  if (ok) setNotice(`Copied link for ${activeShare.label}.`);
                  else shareInputRef.current?.focus();
                }}
              >
                Copy link
              </button>
              <button
                type="button"
                className="coach-btn coach-btn-sm"
                onClick={() => setActiveShare(null)}
              >
                Done
              </button>
            </div>
          </div>
        )}

        {subviewParent && (
          <div className="loop-subview-bar">
            <Button variant="outline" size="sm" onClick={() => setTab(subviewParent.tab)}>
              ← Back to {subviewParent.label}
            </Button>
          </div>
        )}
        {TAB_ORDER.includes(tab) && tab !== 'lab' && tab !== 'matches' && insightsError && (
          <div className="coach-alert coach-alert-error" role="alert">
            {insightsError} <Button variant="outline" onClick={() => loadInsights()}>Retry</Button>
          </div>
        )}
        {tab === 'today' && !showLibrary && !habit && <p role="status">Loading your habit…</p>}
        {tab === 'today' && habit && (
          <TapeToday habit={habit} week={week} reel={dailyReel} watch={() => setTab('review')}
            library={() => setTab('matches')} choose={id => {
              setSelectedHabit(id);
              try {
                if (id) localStorage.setItem('tape-habit:' + userId, id);
                else localStorage.removeItem('tape-habit:' + userId);
              } catch {}
            }} />
        )}
        {tab === 'review' && reviewReel && bootLoading && <p role="status">Loading maps…</p>}
        {tab === 'review' && reviewReel && !bootLoading && (
          <TapeReview key={searchParams.get('reel') || 'daily'} Viewer={CoachViewer3D} reel={reviewReel}
            token={token} maps={maps} matches={matches}
            marks={marks} toggleMark={toggleMark} choose={() => setTab('reels')}
            onGoWeek={() => setTab('week')}
            open={clip => openReelClip(clip, reviewReel.tag, 'aim')} />
        )}
        {tab === 'week' && week && (
          <TapeWeek insights={insights} habit={habit} marks={marks}
            analyzing={analyzingAll} analyze={analyzeMatches}
            open={clip => openReelClip(clip, habit?.reel, 'aim')}
            onOpenMatch={game => openMatchIn3D(game, 'study')}
            onOpenRound={(game, roundIdx) => openMatchIn3D(game, 'round', roundIdx)}
            trends={() => setTab('trends')} />
        )}
        {tab === 'week' && !week && !insightsError && (
          <div role="status">{!insights ? 'Loading games…' : 'Analyze a match to see your week.'}</div>
        )}
        {tab === 'lab' && bootLoading && <p role="status">Loading maps and matches…</p>}
        {tab === 'lab' && !bootLoading && (
          <>
            <TapeLab matches={matches} maps={maps} navigate={setTab} sandbox={openMapFlashLab} />
            <ConnectedPCs token={token} />
          </>
        )}
        {showLibrary && habitView && (
          <div className="loop-actions loop-library">
            <Button variant="outline" onClick={() => setTab('queue')}>Before Queue</Button>
            <Button variant="outline" onClick={() => setTab('reels')}>Reels</Button>
            <Button variant="outline" onClick={() => setTab('trends')}>Trends</Button>
          </div>
        )}
        {showLibrary && (bootstrapFresh || matches.length > 0) && (
          <TapeFilmRoom
            matches={matches}
            maps={maps}
            gameId={gameId}
            isSourceGame={isSourceGame}
            focus={sessionPulse?.topFocus || null}
            loading={bootLoading}
            watchLine={(m) => matchTakeaway(m).text}
            hasMapsTab={habitView || tabsConfig.some((t) => t.id === 'maps')}
            onMatchView={(m) => openMatchIn3D(m, 'round')}
            onStudy={(m) => openMatchIn3D(m, 'study')}
            onSandbox={(mapMeta) => openMapFlashLab(mapMeta)}
            onWarm={(m, mapMeta) => mapMeta && warm3D(mapMeta, m.match_id, m.replay_sha256)}
            onShowMaps={() => setTab('maps')}
            onRetry={() => loadBootstrap(gameId)}
          />
        )}

        {tab === 'matches' && isSourceGame && (
          <div className="coach-grid">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <section className="coach-card">
                <div className="coach-section-head">
                  <h2>
                    <Play size={18} />
                    {gameId === 'csgo' ? 'CS:GO' : 'CS2'} Cloud Replays
                  </h2>
                  {isOwnerView && matches.some((m) => m.has_replay && m.analysis_status !== 'ready') && (
                    <button
                      type="button"
                      className="coach-btn coach-btn-sm coach-btn-accent"
                      disabled={analyzingAll}
                      onClick={handleAnalyzeQueued}
                    >
                      <Sparkles size={14} />
                      {analyzingAll ? 'Analyzing…' : 'Analyze All'}
                    </button>
                  )}
                </div>

                {bootLoading && !matches.length ? (
                  <div className="coach-skeleton-list">
                    <div className="coach-skeleton-line" />
                    <div className="coach-skeleton-line" />
                  </div>
                ) : matches.length > 0 ? (
                  <ul className="coach-list">
                    {matches.map((m) => {
                      const s = m.study_summary_json || {};
                      const isReady = m.analysis_status === 'ready';
                      const mapMeta = maps.find((item) => item.map_id === (m.map_id || '').toLowerCase());
                      const gameQs = `?game=${encodeURIComponent(gameId)}`;
                      return (
                        <li key={m.match_id} className="coach-match-card">
                          <div className="coach-map-thumb">
                            <Compass size={24} color="#c4b59d" />
                          </div>
                          <div className="coach-match-main">
                            <div className="coach-match-head">
                              <span className="coach-match-title">{formatMapTitle(m.map_id)}</span>
                              <span className="coach-map-pill">{gameId === 'csgo' ? 'CS:GO' : 'CS2'}</span>
                              {!isOwnerView && !playerParam && (m.player_username || m.player_handle) && (
                                <Link
                                  to={
                                    m.player_username
                                      ? `/tape/@${encodeURIComponent(m.player_username)}${gameQs}`
                                      : `/tape?player=${encodeURIComponent(m.player_handle)}&game=${encodeURIComponent(gameId)}`
                                  }
                                  className="coach-muted"
                                  style={{ textDecoration: 'underline' }}
                                >
                                  {m.player_name || m.player_handle}
                                </Link>
                              )}
                              {m.played_at && <span className="coach-muted">{formatShortDate(m.played_at)}</span>}
                              {((isReady && s.fights_count > 0) || (m.notes_count || 0) > 0) && (
                                <span className="coach-match-submeta">
                                  {[
                                    isReady && s.fights_count > 0 ? `${s.fights_count} fights` : '',
                                    (m.notes_count || 0) > 0
                                      ? `${m.notes_count} ${m.notes_count === 1 ? 'note' : 'notes'}`
                                      : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                              )}
                            </div>

                            {isReady ? (
                              <div className="coach-stat-pills">
                                <span className="coach-stat-pill">
                                  {s.kills ?? 0} / {s.deaths ?? 0} K/D
                                </span>
                                <span className={`coach-stat-pill${(s.headshot_pct || 0) >= 35 ? ' is-good' : ''}`}>
                                  {s.headshot_pct ?? 0}% HS
                                </span>
                                {s.total_rounds > 0 && (
                                  <span className="coach-stat-pill">
                                    {s.total_rounds} {s.total_rounds === 1 ? 'round' : 'rounds'}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <div className="coach-meta">
                                Playable in 3D · {m.analysis_status === 'queued' ? 'click Analyze All for K/D & fight summary.' : `Status: ${m.analysis_status}`}
                              </div>
                            )}
                          </div>

                          <div className="coach-match-actions">
                            {m.has_replay && (
                              <>
                                <button
                                  type="button"
                                  className="coach-btn coach-btn-sm coach-btn-accent"
                                  title="Open full 3D GOTV replay with smokes, grenades, notes & shareable link"
                                  onMouseEnter={() => warm3D(mapMeta || null, m.match_id, m.replay_sha256)}
                                  onClick={() => openMatchIn3D(m, 'round')}
                                >
                                  <Play size={14} />
                                  Full Replay
                                </button>
                                <button
                                  type="button"
                                  className="coach-btn coach-btn-sm tape-share-btn"
                                  aria-label="Share replay"
                                  title="Copy direct 3D replay link"
                                  disabled={sharingMatchId === m.match_id}
                                  onClick={() => handleShareMatch(m)}
                                >
                                  <Share2 size={14} aria-hidden="true" />
                                  Share
                                </button>
                                {isOwnerView && (
                                  <>
                                    <button
                                      type="button"
                                      className={`coach-btn coach-btn-sm${m.is_public === false ? '' : ' is-shared'}`}
                                      aria-label={m.is_public === false ? 'Make replay public' : 'Make replay private'}
                                      aria-pressed={m.is_public !== false}
                                      disabled={busyVisibilityId === m.match_id}
                                      title={
                                        m.is_public === false
                                          ? 'Private — click to publish to your profile & Open Book'
                                          : 'Public — click to make private'
                                      }
                                      onClick={() => handleToggleVisibility(m)}
                                    >
                                      {m.is_public === false ? <Lock size={13} aria-hidden="true" /> : <Globe size={13} aria-hidden="true" />}
                                      {m.is_public === false ? 'Private' : 'Public'}
                                    </button>
                                    <button
                                      type="button"
                                      className={`coach-btn coach-btn-sm coach-btn-icon${m.replay_pinned ? ' is-pinned' : ''}`}
                                      aria-label={m.replay_pinned ? 'Unpin' : 'Pin'}
                                      aria-pressed={Boolean(m.replay_pinned)}
                                      disabled={busyPinId === m.match_id}
                                      title={m.replay_pinned ? 'Unpin replay' : 'Pin replay (keeps VOD from expiring)'}
                                      onClick={() => handleTogglePin(m)}
                                    >
                                      {m.replay_pinned ? <PinOff size={14} /> : <Pin size={14} />}
                                    </button>
                                  </>
                                )}
                              </>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : bootstrapFresh && (
                  <p className="coach-muted">
                    {isOwnerView
                      ? `No cloud ${gameId === 'csgo' ? 'CS:GO' : 'CS2'} replays uploaded yet. Drop a parsed .json or .json.gz round on the right to share it publicly in 3D — no local server needed for viewers.`
                      : `No public cloud ${gameId === 'csgo' ? 'CS:GO' : 'CS2'} replays here yet.`}
                  </p>
                )}
              </section>

              {(localNodeUrl || sourceRounds.length > 0 || sourceMaps.length > 0) && (
                <section className="coach-card">
                  <div className="coach-section-head">
                    <h2>
                      <Compass size={18} />
                      Local / Tailnet Node Rounds
                    </h2>
                    {localNodeUrl && (
                      <span className="coach-pill is-good">
                        Connected · {sourceRounds.length} {sourceRounds.length === 1 ? 'round' : 'rounds'}
                      </span>
                    )}
                  </div>

                  {sourceMaps.length > 0 && (
                    <div className="coach-node-maps">
                      <span className="coach-muted">Local 3D maps:</span>
                      {sourceMaps.map((mapName) => (
                        <button
                          key={mapName}
                          type="button"
                          className="coach-btn coach-btn-sm"
                          onClick={() => {
                            enter3D({
                              mapMeta: { map_id: mapName, display_name: mapName },
                              matchId: null,
                              isCloudMatch: false,
                              initialMode: 'round',
                            });
                          }}
                        >
                          <Compass size={13} />
                          {mapName}
                        </button>
                      ))}
                    </div>
                  )}

                  {sourceRounds.length > 0 ? (
                    <ul className="coach-list">
                      {sourceRounds.map((r) => {
                        const score = Array.isArray(r.scoreBefore) ? r.scoreBefore.join(' : ') : '';
                        return (
                          <li key={r.id} className="coach-match-card">
                            <div className="coach-map-thumb">
                              <Compass size={24} color="#c4b59d" aria-hidden="true" />
                            </div>
                            <div className="coach-match-main">
                              <div className="coach-match-head">
                                <span className="coach-match-title">{r.map || 'Source Map'}</span>
                                <span className="coach-map-pill">Round {Number(r.round || 0) + 1}</span>
                                {score && <span className="coach-muted">Score {score}</span>}
                                {typeof r.kills === 'number' && <span className="coach-muted">{r.kills} kills</span>}
                              </div>
                              {r.title && <div className="coach-muted" style={{ marginTop: 4 }}>{r.title}</div>}
                            </div>
                            <div className="coach-row-actions">
                              <button
                                type="button"
                                className="coach-btn coach-btn-sm coach-btn-accent"
                                onClick={() => {
                                  enter3D({
                                    mapMeta: { map_id: r.map || r.id, display_name: r.map || r.id },
                                    matchId: r.id,
                                    isCloudMatch: false,
                                    initialMode: 'round',
                                  });
                                }}
                              >
                                <Play size={13} />
                                Full Replay
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="coach-muted">
                      No local {gameId.toUpperCase()} rounds found in <code>viewer-rounds</code> on {localNodeUrl}. Local BSP geometry still layers automatically onto any cloud replay you open.
                    </p>
                  )}
                </section>
              )}
            </div>

            <div className="coach-sidebar-stack">
              {isOwnerView ? (
                <section className="coach-card">
                  <h2>
                    <Upload size={17} />
                    Upload {gameId === 'csgo' ? 'CS:GO' : 'CS2'} Replays
                  </h2>
                  <p id="coach-source-upload-visibility" className="coach-muted" style={{ marginTop: 0 }}>
                    New uploads start private — only you see them until you click Share or Public. Plain <code>viewer-rounds/*.json</code> files are gzipped automatically in-browser.
                  </p>
                  <label
                    className={`coach-upload-box${draggingFiles ? ' is-dragging' : ''}`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDraggingFiles(true);
                    }}
                    onDragLeave={() => setDraggingFiles(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDraggingFiles(false);
                      const dropped = Array.from(e.dataTransfer?.files || []);
                      processUploadedFiles(dropped);
                    }}
                  >
                    <Upload size={22} />
                    <span>{uploading ? 'Uploading & analyzing…' : 'Drop or pick .json / .json.gz replays'}</span>
                    <input
                      type="file"
                      aria-describedby="coach-source-upload-visibility"
                      className="coach-sr-input"
                      multiple
                      accept=".json,.gz,.json.gz"
                      disabled={uploading}
                      onChange={handleFileUpload}
                    />
                  </label>
                </section>
              ) : (
                <section className="coach-card">
                  <h2>
                    <BookOpen size={17} />
                    Open Book Film Room
                  </h2>
                  <p className="coach-muted" style={{ marginTop: 0 }}>
                    Every cloud {gameId === 'csgo' ? 'CS:GO' : 'CS2'} replay opens directly in 3D with tactical silhouettes, smokes, and collaborative notes — no local setup required.
                  </p>
                  {!isSignedIn && (
                    <Link to={signInHref} className="coach-btn coach-btn-accent" style={{ width: '100%', justifyContent: 'center' }}>
                      Sign in to Upload &amp; Pin Notes
                    </Link>
                  )}
                </section>
              )}

              <aside className="coach-card">
                <h3>Local / Tailnet BSP Node (Optional)</h3>
                <p className="coach-muted" style={{ marginTop: 0 }}>
                  Connect your PC&apos;s Tape node to stream full baked BSP maps, rigged models, and local <code>viewer-rounds</code> straight into Tape — zero copyrighted map assets on the public VPS.
                </p>
                <form
                  className="coach-node-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    connectLocalNode(localNodeDraft);
                  }}
                >
                  <input
                    type="text"
                    aria-label="Local or Tailnet Tape node URL"
                    value={localNodeDraft}
                    onChange={(e) => setLocalNodeDraft(e.target.value)}
                    placeholder="http://127.0.0.1:8765 or http://gaming-pc:8765"
                  />
                  <button type="submit" className="coach-btn coach-btn-sm coach-btn-accent" disabled={localNodeLoading}>
                    {localNodeLoading ? 'Connecting…' : localNodeUrl ? 'Refresh' : 'Connect Node'}
                  </button>
                  {localNodeUrl && (
                    <button
                      type="button"
                      className="coach-btn coach-btn-sm"
                      onClick={() => {
                        saveLocalNodeUrl('');
                        setLocalNodeUrl('');
                        setLocalHealth(null);
                        setLocalRounds([]);
                        setLocalNodeError('');
                      }}
                    >
                      Disconnect
                    </button>
                  )}
                </form>
                {localNodeError && <div className="coach-alert coach-alert-error">{localNodeError}</div>}
                <details className="coach-details" style={{ marginTop: 10 }}>
                  <summary>How to start tape_local.py</summary>
                  <pre className="coach-cli-code">{`# Local machine only:\npython projects/coach-client/tape_local.py\n\n# Serve across Tailnet:\npython projects/coach-client/tape_local.py --host 0.0.0.0 --port 8765`}</pre>
                </details>
              </aside>
            </div>
          </div>
        )}

        {showLibrary && !isSourceGame && (
          <div className={isOwnerView ? "coach-grid" : "coach-grid tape-public-library"}>
            <section className="coach-card">
              <div className="coach-section-head">
                <h2>
                  <Play size={18} />
                  {publicLibrary && !playerParam ? 'Public replays' : 'Recent recordings'}
                </h2>
                <div className="coach-row-actions">
                  {isOwnerView && playableOwnerMatches.length > 0 && (
                    <span className="coach-visibility-summary" title="Replays visible on your public profile vs kept private">
                      {ownerPublicCount} public · {ownerPrivateCount} private
                    </span>
                  )}
                  {isOwnerView && matches.some((m) => m.has_replay && m.analysis_status !== 'ready') && (
                    <button
                      type="button"
                      className="coach-btn coach-btn-sm coach-btn-accent"
                      disabled={analyzingAll}
                      onClick={handleAnalyzeQueued}
                    >
                      <Sparkles size={14} />
                      {analyzingAll ? 'Analyzing…' : 'Analyze All'}
                    </button>
                  )}
                </div>
              </div>

              {sessionPulse && (
                <div className="coach-session-pulse">
                  <span>
                    <strong>{sessionPulse.count} analyzed</strong> · Avg {sessionPulse.avgHs}% HS ·{' '}
                    <span className={sessionPulse.avgMv >= 20 ? 'is-warn' : 'is-good'}>
                      {sessionPulse.avgMv}% Moving
                    </span>
                  </span>
                </div>
              )}

              {bootLoading && !matches.length ? (
                <div className="coach-skeleton-list">
                  <div className="coach-skeleton-line" />
                  <div className="coach-skeleton-line" />
                  <div className="coach-skeleton-line" />
                </div>
              ) : !matches.length && bootstrapFresh && !bootError ? (
                <p className="coach-muted">
                  {isOwnerView
                    ? `${profile?.username ? `@${profile.username}` : 'This account'} has no VALORANT recordings yet. Open Public replays to watch a friend’s matches, or upload your own here.`
                    : playerParam ? 'This player has no public recordings for this game yet.' : 'No public recordings for this game yet.'}
                </p>
              ) : (
                <ul className="coach-list">
                  {matches.map((m) => {
                    const vis = getMapVisual(m.map_id);
                    const agentUrl = getAgentIconUrl(m.agent);
                    const s = m.study_summary_json || {};
                    const isReady = m.analysis_status === 'ready';
                    const mapMeta = maps.find((item) => item.map_id === (m.map_id || '').toLowerCase());
                    return (
                      <li key={m.match_id} className="coach-match-card">
                        <div className="coach-map-thumb">
                          {vis?.splash || vis?.minimap ? (
                            <img
                              src={vis.splash || vis.minimap}
                              alt={formatMapTitle(m.map_id)}
                              className={vis.splash ? 'coach-map-thumb-art' : 'coach-map-thumb-minimap'}
                              loading="lazy"
                            />
                          ) : (
                            <Compass size={24} color="#c4b59d" />
                          )}
                          {agentUrl && (
                            <img
                              src={agentUrl}
                              alt={m.agent || 'Agent'}
                              className="coach-agent-badge"
                              loading="lazy"
                            />
                          )}
                        </div>

                        <div className="coach-match-main">
                          <div className="coach-match-head">
                            <span className="coach-match-title">{formatMapTitle(m.map_id)}</span>
                            <span className="coach-map-pill">{m.agent || 'Agent'}</span>
                            {!isOwnerView && !playerParam && (m.player_username || m.player_handle) && (
                              <Link
                                to={
                                  m.player_username
                                    ? `/tape/@${encodeURIComponent(m.player_username)}`
                                    : `/tape?player=${encodeURIComponent(m.player_handle)}`
                                }
                                className="coach-muted"
                                style={{ textDecoration: 'underline' }}
                              >
                                {m.player_name || m.player_handle}
                              </Link>
                            )}
                            {((isOwnerView && linkedAccounts.length > 1) ||
                              (playerParam && (publicProfile?.accounts?.length || 0) > 1)) &&
                              (s.focus_name || m.player_handle) && (
                                <span className="coach-account-pill is-compact">{s.focus_name || m.player_handle}</span>
                              )}
                            {m.played_at && <span className="coach-muted">{formatShortDate(m.played_at)}</span>}
                            {!m.has_replay && <span className="coach-muted">Summary only</span>}
                            {((isReady && (s.fights_count > 0 || s.flashes_thrown > 0)) || (m.notes_count || 0) > 0) && (
                              <span className="coach-match-submeta">
                                {[
                                  isReady && s.fights_count > 0 ? `${s.fights_count} fights` : '',
                                  isReady && s.flashes_thrown > 0 ? `${s.flashes_thrown} flashes` : '',
                                  (m.notes_count || 0) > 0 ? `${m.notes_count} ${m.notes_count === 1 ? 'note' : 'notes'}` : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            )}
                          </div>

                          {isReady ? (
                            <>
                              <div className="coach-stat-pills">
                                <span className="coach-stat-pill">
                                  {s.kills ?? 0} / {s.deaths ?? 0} K/D
                                </span>
                                {headlinePills(s.mechanics).map((pill) => (
                                  <span key={pill.key} className={`coach-stat-pill${pill.tone ? ` is-${pill.tone}` : ''}`} title={pill.title}>
                                    {pill.text}
                                  </span>
                                ))}
                              </div>
                              {(() => {
                                const tip = matchTakeaway(m);
                                return <div className={`coach-match-takeaway is-${tip.tone}`}>{tip.text}</div>;
                              })()}
                              {!isOwnerView && s.mechanics && <MechanicsCard mechanics={s.mechanics} />}
                            </>
                          ) : (
                            <div className="coach-meta">
                              Status: {m.analysis_status} — click Analyze All to extract fight clips &amp; flash grades.
                            </div>
                          )}
                        </div>

                        <div className="coach-match-actions">
                          {m.has_replay && (
                            <>
                              <button
                                type="button"
                                className="coach-btn coach-btn-sm coach-btn-accent"
                                title="Your duels, crosshair aim & flash takeaways step by step"
                                onMouseEnter={() => mapMeta && warm3D(mapMeta, m.match_id, m.replay_sha256)}
                                onClick={() => openMatchIn3D(m, 'study')}
                              >
                                <Crosshair size={14} />
                                Fight Study
                              </button>
                              <button
                                type="button"
                                className="coach-btn coach-btn-sm coach-btn-gold"
                                title="All 10 players, tactical radar, observer HUD & Flash Lab"
                                onMouseEnter={() => mapMeta && warm3D(mapMeta, m.match_id, m.replay_sha256)}
                                onClick={() => openMatchIn3D(m, 'round')}
                              >
                                <Play size={14} />
                                Full Replay
                              </button>
                              <button
                                type="button"
                                className="coach-btn coach-btn-sm tape-share-btn"
                                aria-label="Share replay"
                                title="Copy direct 3D replay link"
                                disabled={sharingMatchId === m.match_id}
                                onClick={() => handleShareMatch(m)}
                              >
                                <Share2 size={14} aria-hidden="true" />
                                Share
                              </button>
                              {isOwnerView && (
                                <>
                                  <button
                                    type="button"
                                    className={`coach-btn coach-btn-sm${m.is_public === false ? '' : ' is-shared'}`}
                                    aria-label={m.is_public === false ? 'Make replay public' : 'Make replay private'}
                                    aria-pressed={m.is_public !== false}
                                    disabled={busyVisibilityId === m.match_id}
                                    title={
                                      m.is_public === false
                                        ? 'Private — click to publish to your profile & Open Book'
                                        : 'Public — click to make private'
                                    }
                                    onClick={() => handleToggleVisibility(m)}
                                  >
                                    {m.is_public === false ? <Lock size={13} aria-hidden="true" /> : <Globe size={13} aria-hidden="true" />}
                                    {m.is_public === false ? 'Private' : 'Public'}
                                  </button>
                                  <button
                                    type="button"
                                    className={`coach-btn coach-btn-sm coach-btn-icon${m.replay_pinned ? ' is-pinned' : ''}`}
                                    aria-label={m.replay_pinned ? 'Unpin' : 'Pin'}
                                    aria-pressed={Boolean(m.replay_pinned)}
                                    disabled={busyPinId === m.match_id}
                                    title={m.replay_pinned ? 'Unpin replay' : 'Pin replay (keeps VOD from expiring)'}
                                    onClick={() => handleTogglePin(m)}
                                  >
                                    {m.replay_pinned ? <PinOff size={14} /> : <Pin size={14} />}
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <div className="coach-sidebar-stack">
              {isOwnerView ? (
                <>
                  <section className="coach-card">
                    <h2>
                      <Sparkles size={17} />
                      Active Cues
                    </h2>
                    <div className="coach-cue-chips" style={{ marginBottom: 12 }}>
                      {cues.map((c, idx) => (
                        <span key={`${c.text}-${idx}`} className={`coach-chip${c.done ? ' is-done' : ''}`}>
                          <button
                            type="button"
                            className="coach-chip-toggle"
                            title="Toggle done"
                            disabled={!bootstrapFresh}
                            onClick={() =>
                              persistCues(cues.map((item, i) => (i === idx ? { ...item, done: !item.done } : item)))
                            }
                          >
                            {c.text}
                          </button>
                          <button
                            type="button"
                            className="coach-chip-remove"
                            aria-label={`Remove ${c.text}`}
                            disabled={!bootstrapFresh}
                            onClick={() => persistCues(cues.filter((_, i) => i !== idx))}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      {!cues.length && <span className="coach-muted">Add 1–2 pre-round reminders.</span>}
                    </div>
                    <form onSubmit={handleAddCue} className="coach-inline-form">
                      <input
                        type="text"
                        value={cueInput}
                        onChange={(e) => setCueInput(e.target.value)}
                        placeholder={bootstrapFresh ? 'Quick cue…' : 'Syncing cues…'}
                        disabled={!bootstrapFresh}
                        maxLength={100}
                      />
                      <button
                        type="submit"
                        className="coach-btn coach-btn-sm"
                        aria-label="Add cue"
                        disabled={!bootstrapFresh || !cueInput.trim()}
                      >
                        <Plus size={15} />
                      </button>
                    </form>
                  </section>

                  <section className="coach-card">
                    <h2>
                      <Upload size={17} />
                      Sync Local Demos
                    </h2>
                    <p id="coach-upload-visibility" className="coach-muted" style={{ marginTop: 0 }}>
                      New uploads start private until you click Share or Public. Tape keeps up to 15 recent replays and 5 pinned replays. Summaries never expire.
                    </p>
                    <label
                      className={`coach-upload-box${draggingFiles ? ' is-dragging' : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDraggingFiles(true);
                      }}
                      onDragLeave={() => setDraggingFiles(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDraggingFiles(false);
                        const dropped = Array.from(e.dataTransfer?.files || []);
                        processUploadedFiles(dropped);
                      }}
                    >
                      <Upload size={22} />
                      <span>{uploading ? 'Uploading & analyzing…' : 'Drop or pick .json.gz replays'}</span>
                      <input
                        type="file"
                        aria-describedby="coach-upload-visibility"
                        className="coach-sr-input"
                        multiple
                        accept=".gz,.json.gz"
                        disabled={uploading}
                        onChange={handleFileUpload}
                      />
                    </label>
                    <details className="coach-details">
                      <summary>Local CLI Sync (no stored credentials)</summary>
                      <pre className="coach-code">
{`python projects/coach-client/client.py list
# Upload pre-parsed .json.gz via Cozy Commons MCP:
# coach_begin_replay_upload -> client.py upload -> coach_finalize_replay`}
                      </pre>
                    </details>
                  </section>
                </>
              ) : (
                <section className="coach-card">
                  <h2>
                    <BookOpen size={17} />
                    Open Book Film Room
                  </h2>
                  <p className="coach-muted" style={{ marginTop: 0 }}>
                    You can watch and study every public recording here without an account.
                  </p>
                  {!isSignedIn && (
                    <Link to={signInHref} className="coach-btn coach-btn-sm coach-btn-accent">
                      Sign in to upload &amp; save playbooks
                    </Link>
                  )}
                </section>
              )}
            </div>
          </div>
        )}

        {tab === 'queue' && (
          <div className="coach-grid">
            <section className="coach-card">
              <h2>
                <Flame size={18} />
                Before-Queue Focus
              </h2>
              {insightsError && <div className="coach-alert coach-alert-error">{insightsError}</div>}
              <div className="coach-kpi-row">
                <div className="coach-kpi">
                  <span>Analyzed</span>
                  <strong>{insights?.before_queue?.analyzed_matches ?? (insightsLoading ? '…' : '—')}</strong>
                </div>
                <div className="coach-kpi">
                  <span>Playable VODs</span>
                  <strong>{insights?.before_queue?.playable_replays ?? (insightsLoading ? '…' : '—')}</strong>
                </div>
                <div className="coach-kpi">
                  <span>Duels won vs lobby</span>
                  <strong>
                    {insights?.before_queue?.duels
                      ? `${Math.round((100 * insights.before_queue.duels.you[0]) / insights.before_queue.duels.you[1])}% vs ${Math.round((100 * insights.before_queue.duels.lobby[0]) / insights.before_queue.duels.lobby[1])}%`
                      : '—'}
                  </strong>
                  {insights?.before_queue?.duels && (
                    <small className="coach-meta">
                      {comparisonText(insights.before_queue.duels.p, insights.before_queue.duels.you[1])}
                    </small>
                  )}
                </div>
              </div>
              <ul className="coach-list">
                {(insights?.before_queue?.focus_items || []).map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="coach-focus-btn"
                      onClick={() => setTab(reels.some(r => r.tag === item.reel) ? 'review' : 'matches', item.reel)}
                    >
                      <div>
                        <strong>{item.title}</strong>
                        <div className="coach-meta">{item.action}</div>
                      </div>
                      <ChevronRight size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
            <section className="coach-card">
              <h2>Quick Launch</h2>
              <p className="coach-muted">Jump straight into a reel, sticky cues, or 3D Flash Lab before queuing.</p>
              <div className="coach-stack">
                <button type="button" className="coach-btn coach-btn-accent" onClick={() => setTab('reels')}>
                  <Film size={15} />
                  Watch Learning Reels
                </button>
                <button type="button" className="coach-btn coach-btn-gold" onClick={() => setTab('maps')}>
                  <Compass size={15} />
                  Open 3D Flash Lab
                </button>
                <a
                  href={`/tape/cue?game=${encodeURIComponent(gameId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="coach-btn"
                >
                  <StickyNote size={15} />
                  Pop Out Sticky Note
                </a>
              </div>
            </section>
          </div>
        )}

        {(tab === 'reels' || (tab === 'review' && !reviewReel && !insightsError)) && (
          <section className="coach-card">
            <h2>
              <Film size={18} />
              Learning Reels
            </h2>
            {insightsError && <div className="coach-alert coach-alert-error">{insightsError}</div>}
            {!insights && !insightsError ? (
              <div className="coach-skeleton-list" role="status" aria-label="Loading reels">
                <div className="coach-skeleton-line" />
                <div className="coach-skeleton-line" />
              </div>
            ) : !(insights?.reels?.length) ? (
              <p className="coach-muted">Analyze a replay to see clips here.</p>
            ) : (
              <div className="coach-stack">
                {insights.reels.map((reel) => (
                  <article key={reel.tag} className="coach-reel-card">
                    <div className="coach-section-head">
                      <h3>
                        {reel.title} ({reel.count})
                      </h3>
                      <span className="coach-meta">{reel.description}</span>
                    </div>
                    {reel.tag !== 'fall' && <Button variant="outline" onClick={() => setTab('review', reel.tag)}>Watch reel</Button>}
                    <div className="coach-clip-carousel">
                      {reel.clips.slice(0, 12).map((clip) => {
                        const vis = getMapVisual(clip.map_id);
                        const mapMeta = maps.find((item) => item.map_id === (clip.map_id || '').toLowerCase());
                        const matched = matches.find((item) => item.match_id === clip.match_id);
                        const speed = Number(clip.metrics_json?.first_shot_speed_ms || 0);
                        const offset = sightOffset(clip);
                        const height = clip.metrics_json?.height_difference || (offset ? 'crosshair ' + offset : '–');
                        return (
                          <button
                            key={`${clip.match_id}-${clip.fight_id}`}
                            type="button"
                            className="coach-clip-item"
                            onMouseEnter={() => mapMeta && warm3D(mapMeta, clip.match_id, matched?.replay_sha256)}
                            onClick={() => openReelClip(clip, reel.tag)}
                          >
                            {vis?.minimap && (
                              <img
                                src={vis.minimap}
                                alt={formatMapTitle(clip.map_id)}
                                className="coach-clip-thumb"
                                loading="lazy"
                              />
                            )}
                            <div className="coach-clip-body">
                              <div className="coach-clip-top">
                                <span className="coach-map-pill">{formatMapTitle(clip.map_id)}</span>
                                <strong>R{clip.round_num + 1}</strong>
                                <span>· {clipVerb(clip)}</span>
                              </div>
                              <div className="coach-clip-meta">
                                {clip.metrics_json?.weapon || 'Weapon'}
                                {reel.tag === 'off_head_height' ? ' · ' + height : speed > 0 ? ` · ${speed} m/s` : ''}
                              </div>
                            </div>
                            <Play size={14} />
                          </button>
                        );
                      })}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === 'trends' && (
          <section className="coach-card">
            <h2>
              <TrendingUp size={18} />
              Solo Trends (Last {insights?.trends?.length || 0} Analyzed Matches)
            </h2>
            {insightsError && <div className="coach-alert coach-alert-error">{insightsError}</div>}
            {insightsLoading && !insights ? (
              <div className="coach-skeleton-list">
                <div className="coach-skeleton-line" />
              </div>
            ) : !(insights?.trends?.length) ? (
              <p className="coach-muted">Analyze matches to track headshot %, moving-shot %, and flash impact over time.</p>
            ) : (
              <>
                <CoachTrendChart trends={insights.trends} />
                <div className="coach-trends-table-wrap">
                  <table className="coach-trends-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Map</th>
                        <th>Agent</th>
                        <th>K / D</th>
                        <th>Duels (lobby)</th>
                        <th>Kill time (lobby)</th>
                        <th>HS %</th>
                        <th>Flashes (Blinded)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {insights.trends.map((t) => (
                        <tr key={t.match_id}>
                          <td>{formatShortDate(t.played_at) || '—'}</td>
                          <td>
                            <span className="coach-map-pill">{formatMapTitle(t.map_id)}</span>
                          </td>
                          <td>{t.agent || '—'}</td>
                          <td>
                            {t.kills ?? '–'} / {t.deaths ?? '–'}
                          </td>
                          <td>
                            {t.duels_you?.[1] && t.duels_lobby?.[1]
                              ? `${t.duels_you[0]}/${t.duels_you[1]} (${Math.round((100 * t.duels_lobby[0]) / t.duels_lobby[1])}%) · ${comparisonText(t.duels_p, t.duels_you[1])}`
                              : '—'}
                          </td>
                          <td>
                            {t.mechanics?.kill_time
                              ? `${Math.round(t.mechanics.kill_time.you)} ms (${Math.round(t.mechanics.kill_time.lobby)}) · ${comparisonText(t.mechanics.kill_time.p, t.mechanics.kill_time.n)}`
                              : '—'}
                          </td>
                          <td>{t.headshot_pct == null ? '–' : t.headshot_pct + '%'}</td>
                          <td>
                            {t.flashes_thrown} ({t.enemies_blinded})
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {tab === 'maps' && (
          <section className="coach-card">
            <div className="coach-section-head">
              <h2>
                <Compass size={18} />
                3D Maps
              </h2>
              <span className="coach-muted tape-maps-count">
                {bootstrapFresh || maps.length > 0
                  ? `${maps.length} installed for ${gameId.toUpperCase()}`
                  : libraryFailed ? 'Maps unavailable' : 'Loading maps…'}
              </span>
            </div>
            {!maps.length ? bootstrapFresh && (
              <div className="tape-maps-empty" role="status">
                <TapeMark size={36} />
                <p className="coach-muted">
                  No 3D maps are installed for {gameId.toUpperCase()} on this server, so recordings can&apos;t open in 3D yet.
                </p>
                <button type="button" className="coach-btn coach-btn-sm" onClick={() => loadBootstrap(gameId)}>
                  Check again
                </button>
              </div>
            ) : (
              <div className="coach-map-grid">
                {maps.map((m) => {
                  const vis = getMapVisual(m.map_id);
                  const savedCount = savedThrowsByMap[m.map_id] || 0;
                  const onMap = recordingsByMap.get(m.map_id) || [];
                  const latest = onMap[0];
                  return (
                    <article key={`${m.game_id}-${m.map_id}`} className="coach-map-tile">
                      <div className="coach-map-tile-art">
                        {vis?.banner && (
                          <img
                            src={vis.banner}
                            alt=""
                            className="coach-map-tile-banner"
                            loading="lazy"
                          />
                        )}
                        {vis?.minimap && (
                          <img
                            src={vis.minimap}
                            alt={`${m.display_name} minimap`}
                            className="coach-map-tile-radar"
                            loading="lazy"
                          />
                        )}
                      </div>
                      <div className="coach-map-tile-body">
                        <h3>{m.display_name}</h3>
                        <p className="coach-muted tape-map-facts">
                          {[
                            onMap.length ? `${onMap.length} recording${onMap.length === 1 ? '' : 's'}` : 'No recordings',
                            savedCount > 0 ? `${savedCount} saved lineup${savedCount === 1 ? '' : 's'}` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                        <div className="tape-map-actions">
                          {latest && (
                            <button
                              type="button"
                              className="coach-btn coach-btn-sm coach-btn-accent"
                              aria-label={`Watch latest ${m.display_name} recording`}
                              onMouseEnter={() => warm3D(m, latest.match_id, latest.replay_sha256)}
                              onClick={() => openMatchIn3D(latest, 'round')}
                            >
                              <Play size={14} />
                              Watch latest
                            </button>
                          )}
                          <button
                            type="button"
                            className={`coach-btn coach-btn-sm${latest ? '' : ' coach-btn-accent'}`}
                            aria-label={`Open ${m.display_name} sandbox`}
                            onMouseEnter={() => warm3D(m, null)}
                            onClick={() => openMapFlashLab(m)}
                          >
                            <Sparkles size={14} />
                            Sandbox
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
            {missingRecordingMaps.length > 0 && (
              <p className="tape-maps-missing" role="status">
                Not installed yet:{' '}
                {missingRecordingMaps
                  .map(([mapId, count]) => `${formatMapTitle(mapId)} (${count} recording${count === 1 ? '' : 's'})`)
                  .join(', ')}
                . Those recordings stay in your library and open once the map lands.
              </p>
            )}
          </section>
        )}

        {tab === 'playbooks' && (
          <section className="coach-card">
            <div className="coach-section-head">
              <h2>
                <BookOpen size={18} />
                Map Playbook
              </h2>
              {maps.find((m) => m.map_id === pbMapId) && (
                <button
                  type="button"
                  className="coach-btn coach-btn-sm coach-btn-gold"
                  onClick={() => openMapFlashLab(maps.find((m) => m.map_id === pbMapId))}
                >
                  <Sparkles size={14} />
                  Open {formatMapTitle(pbMapId)} Flash Lab
                </button>
              )}
            </div>
            {playbooksError && (
              <div className="coach-alert coach-alert-error" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <span>{playbooksError}</span>
                <button type="button" className="coach-btn coach-btn-sm" onClick={() => loadPlaybooks(gameId)}>
                  Retry
                </button>
              </div>
            )}
            {!playbookMapOptions.length ? (
              <p className="coach-muted">No maps installed for {gameId.toUpperCase()} yet.</p>
            ) : (
              <form onSubmit={handleSavePlaybook} className="coach-stack">
                <div className="coach-row-actions">
                  <select
                    aria-label="Playbook map"
                    value={pbMapId}
                    onChange={(e) => {
                      pbDirtyRef.current = false;
                      setPbMapId(e.target.value);
                    }}
                  >
                    {playbookMapOptions.map((id) => (
                      <option key={id} value={id}>
                        {formatMapTitle(id)}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Playbook side"
                    value={pbSide}
                    onChange={(e) => {
                      pbDirtyRef.current = false;
                      setPbSide(e.target.value);
                    }}
                  >
                    <option value="attack">Attack</option>
                    <option value="defense">Defense</option>
                  </select>
                </div>
                <textarea
                  rows={6}
                  value={pbNotes}
                  disabled={!playbooksLoaded || Boolean(playbooksError)}
                  onChange={(e) => {
                    pbDirtyRef.current = true;
                    setPbNotes(e.target.value);
                  }}
                  placeholder={playbooksLoaded ? 'Default plan, opener flash timings, trade triggers…' : 'Loading playbook…'}
                />
                <div>
                  <button
                    type="submit"
                    className="coach-btn coach-btn-accent"
                    disabled={!playbooksLoaded || Boolean(playbooksError)}
                  >
                    Save Playbook
                  </button>
                </div>
              </form>
            )}
            {(() => {
              const cur = playbooks.find((p) => p.map_id === pbMapId && p.side === pbSide);
              const saved = cur?.saved_throws_json || [];
              const pbMapMeta = maps.find((m) => m.map_id === pbMapId);
              if (!saved.length) return null;
              return (
                <div className="coach-grades-section">
                  <h4>Saved Flash Lineups ({saved.length})</h4>
                  <ul className="coach-list">
                    {saved.map((th, idx) => (
                      <li key={th.id || idx} className="coach-list-row">
                        <div>
                          <strong>{th.name || th.label || `${th.kind} throw`}</strong>
                          {th.verdict && <div className="coach-meta">{th.verdict}</div>}
                        </div>
                        {pbMapMeta && th.id && (
                          <button
                            type="button"
                            className="coach-btn coach-btn-sm coach-btn-gold"
                            onMouseEnter={() => warm3D(pbMapMeta, null)}
                            onClick={() => openMapFlashLab(pbMapMeta, th.id)}
                          >
                            <Play size={13} />
                            Open in 3D
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })()}
          </section>
        )}

        {isOwnerView && <UsagePanel />}
        <TapeSourceLinks />
      </main>
    </div>
  );
}

function SharedCoachView() {
  const { shareToken } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [payload, setPayload] = useState(null);

  const modeParam = searchParams.get('mode');
  const roundParam = searchParams.get('round');
  const timeParam = searchParams.get('t');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    loadViewerChunk().catch(() => {});
    getSharedCoachMatch(shareToken || '')
      .then((data) => {
        if (!active) return;
        const isSourceShared = data?.game_id === 'cs2' || data?.game_id === 'csgo';
        if (!data?.match || (!data?.map && !isSourceShared)) {
          setError('The 3D map for this replay is unavailable.');
        } else {
          setPayload(data);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err.message || 'Replay unavailable.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [shareToken]);

  if (loading) {
    return (
      <div className="coach-shell">
        <div className="coach-viewer-loading">Opening shared 3D replay…</div>
      </div>
    );
  }

  if (error || !payload) {
    return (
      <div className="coach-shell">
        <SiteHeader
          product="Tape"
          to="/tape"
          icon={<TapeMark />}
        />
        <main className="coach-container">
          <div className="coach-card coach-signin-card">
            <div className="coach-brand-icon-wrap">
              <TapeMark size={46} />
            </div>
            <h1 style={{ margin: 0, fontFamily: 'Georgia, serif' }}>Shared Replay Unavailable</h1>
            <p className="coach-muted" style={{ margin: 0 }}>
              {error || 'This replay link is unavailable.'}
            </p>
            <Link to="/tape" className="coach-btn coach-btn-accent">
              Open Tape
            </Link>
          </div>
        </main>
      </div>
    );
  }

  const isSourceShared = payload.game_id === 'cs2' || payload.game_id === 'csgo';
  const resolvedMap = payload.map || {
    map_id: payload.match.map_id || 'source',
    display_name: payload.match.map_id || 'Source Map',
  };

  return (
    <div className="coach-shell">
      <Suspense fallback={<div className="coach-viewer-loading">Opening shared 3D engine…</div>}>
        <CoachViewer3D
          notesApi={matchNotesApi}
          shareToken={shareToken}
          sharedMatch={payload.match}
          maps={payload.map ? [payload.map] : []}
          matches={[payload.match]}
          mapMeta={resolvedMap}
          matchId={payload.match.match_id}
          initialMode={isSourceShared ? 'round' : modeParam === 'round' ? 'round' : 'study'}
          initialRound={roundParam != null && roundParam !== '' ? Number(roundParam) : 0}
          initialTimeSec={timeParam != null && timeParam !== '' ? Number(timeParam) : null}
          gameId={payload.game_id || 'valorant'}
          isCloudMatch
          onBack={() => navigate(isSourceShared ? `/tape?game=${encodeURIComponent(payload.game_id)}` : '/tape')}
        />
      </Suspense>
    </div>
  );
}

function AuthenticatedCoachApp() {
  const { supabase } = useSupabase();
  const [session, setSession] = useState(undefined);
  const location = useLocation();
  const prevUserIdRef = useRef(null);

  useEffect(() => {
    if (!supabase) {
      setSession(null);
      return undefined;
    }
    let mounted = true;
    let receivedChange = false;
    const receive = (value) => {
      if (mounted) setSession(value?.user?.is_anonymous ? null : value ?? null);
    };
    supabase.auth.getSession().then(
      ({ data }) => { if (!receivedChange) receive(data?.session); },
      () => { if (!receivedChange) receive(null); },
    );
    const { data } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      receivedChange = true;
      receive(nextSession);
    });
    return () => {
      mounted = false;
      data?.subscription?.unsubscribe?.();
    };
  }, [supabase]);

  // Clear all user-scoped caches (sessionStorage, bridge memory, roundCache, replay Cache API) on sign-out or account switch
  const activeUserId = session?.user?.id || (session?.access_token ? 'signed-in' : null);
  useEffect(() => {
    if (session === undefined) return;
    if (prevUserIdRef.current && prevUserIdRef.current !== activeUserId) {
      clearAllBootstrapCaches();
      clearUserReplayDiskCache();
    }
    if (!activeUserId) {
      clearAllBootstrapCaches();
      clearUserReplayDiskCache();
    }
    prevUserIdRef.current = activeUserId;
  }, [session, activeUserId]);

  if (session === undefined) {
    return (
      <div className="coach-shell">
        <SiteHeader
          product="Tape"
          to="/tape"
          icon={<TapeMark />}
        />
        <main className="coach-container">
          <div className="coach-card">
            <div className="coach-skeleton-list">
              <div className="coach-skeleton-line" />
              <div className="coach-skeleton-line" />
            </div>
          </div>
        </main>
      </div>
    );
  }

  const signInHref = `/account?next=${encodeURIComponent(location.pathname + location.search)}`;

  return (
    <Routes>
      <Route
        path="connect"
        element={
          <div className="commons-theme coach-shell">
            <SiteHeader product="Tape" to="/tape" icon={<TapeMark />} />
            <main className="coach-container">
              <TapeConnect key={JSON.stringify([activeUserId, location.search])} token={session?.access_token} signInHref={signInHref} />
            </main>
          </div>
        }
      />
      <Route
        path="cue"
        element={
          session?.access_token ? (
            <CoachCueOverlay key={activeUserId} token={session.access_token} />
          ) : (
            <div className="coach-shell">
              <SiteHeader
                product="Tape"
                to="/tape"
                icon={<TapeMark />}
              />
              <main className="coach-container">
                <div className="coach-card coach-signin-card">
                  <div className="coach-brand-icon-wrap">
                    <TapeMark size={46} />
                  </div>
                  <h1 style={{ margin: 0, fontFamily: 'Georgia, serif' }}>Tape Sticky Note</h1>
                  <p className="coach-muted" style={{ margin: 0 }}>
                    Sign in to sync your personal pre-round cues.
                  </p>
                  <Link to={signInHref} className="coach-btn coach-btn-accent">
                    Sign in with Cozy Commons
                  </Link>
                </div>
              </main>
            </div>
          )
        }
      />
      <Route
        path="*"
        element={
          <CoachWorkspace
            key={JSON.stringify([activeUserId, location.pathname, new URLSearchParams(location.search).get('player')])}
            userId={activeUserId}
            token={session?.access_token || ''}
          />
        }
      />
    </Routes>
  );
}

export default function CoachApp() {
  return (
    <Routes>
      <Route path="share/:shareToken" element={<SharedCoachView />} />
      <Route path="*" element={<AuthenticatedCoachApp />} />
    </Routes>
  );
}
