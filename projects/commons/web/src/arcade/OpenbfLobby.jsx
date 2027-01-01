import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeNavigate, usePreviewDigest } from './PackagePreview.jsx';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { useArcadeLoad } from '../perf/useArcadeLoad.jsx';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import {
  KICKED, OpenRooms, PartyPanel, Pick, ROOM_LOST, Tiles, copyText, guestNote, loadMatch, saveMatch, useArcadeRequest, useMouse,
  useOnReturn, usePageTitle,
} from './codLobby.jsx';
import { useCouchGamepads } from './useCouchGamepads.js';
import OpenbfDaily from './OpenbfDaily.jsx';
import { MISSIONS, STORIES, TRAINING, missionNumber, nextMission, storyOf, storyProgress } from './openbfStory.js';
import MouseSetting from './MouseSetting.jsx';
import { withMouse } from './mouse.js';
import './halo-lobby.css';
import './cod-lobby.css';

const DRAFT_KEY = 'cozy.openbf.lobbyDraft';
const KIND_KEY = 'cozy.openbf.kind';
const KINDS = [
  { id: 'battle', label: 'One battle' },
  { id: 'galactic', label: 'Galactic Conquest' },
  { id: 'story', label: 'Story' },
];
const CONQUEST_KEY = 'cozy.openbf.conquestSide';
const STORY_KEY = 'cozy.openbf.story';
const CONQUEST_SIDES = [
  { id: 'all', label: 'Rebel Alliance' },
  { id: 'imp', label: 'Galactic Empire' },
  { id: 'rep', label: 'Republic' },
  { id: 'cis', label: 'Separatists' },
];
const ARMIES = { rep: 'Republic', cis: 'Separatists', all: 'Rebels', imp: 'Empire' };
const ERA_ARMIES = { cw: ['rep', 'cis'], gcw: ['all', 'imp'] };
const MIXED_ARMIES = ['rep,imp', 'all,cis', 'rep,all', 'cis,imp'];
const RULES_KEY = 'cozy.openbf.rules';
const USUAL_RULES = { couch: '', teams: '', reinforcements: '', time_limit: '', first: '', second: '', any_class: '' };
const COUCH = [
  { id: '', label: 'Just you' },
  { id: '2', label: '2: keyboard and a controller' }, { id: '2,pads', label: '2: a controller each' },
  { id: '3', label: '3: keyboard and two controllers' }, { id: '3,pads', label: '3: a controller each' },
  { id: '4', label: '4: keyboard and three controllers' }, { id: '4,pads', label: '4: a controller each' },
];
const REINFORCEMENTS = [
  { id: '', label: 'Usual' }, { id: '50', label: 'Half' }, { id: '200', label: 'Double' }, { id: '400', label: 'Four times' },
];
const TIME_LIMITS = [
  { id: '', label: 'Usual' }, ...['5', '10', '20', '30'].map((id) => ({ id, label: `${id} minutes` })),
];
const DEFAULT_NAVIGATE = (url) => {
  rememberGame('openbf');
  window.location.assign(url);
};
const BOT_COUNTS = [0, 4, 8, 12, 16, 24, 32];
const DEFAULT_META = {
  games: [{ id: 'bf2', label: 'Battlefront II' }, { id: 'bf1', label: 'Battlefront I' }],
  maps: [{ id: 'tat2', label: 'Tatooine: Mos Eisley', game: 'bf2', eras: ['cw', 'gcw'], modes: ['con'], mode_eras: { con: ['gcw', 'cw'] } }],
  eras: [{ id: 'cw', label: 'Clone Wars' }, { id: 'gcw', label: 'Galactic Civil War' }],
  modes: [{ id: 'con', label: 'Conquest' }],
  difficulties: ['easy', 'normal', 'hard', 'elite'],
};
const DEFAULT_DRAFT = { map: 'tat2', era: 'gcw', mode: 'con', bots: 16, difficulty: 'normal', cheats: false, awards: true };

function loadSavedDraft() {
  const saved = loadMatch(DRAFT_KEY) || {};
  const kept = Object.entries(saved).filter(([key, value]) => typeof value === typeof DEFAULT_DRAFT[key] && value !== '');
  const draft = { ...DEFAULT_DRAFT, ...Object.fromEntries(kept) };
  return { ...draft, bots: BOT_COUNTS.includes(draft.bots) ? draft.bots : DEFAULT_DRAFT.bots };
}

const PLAY_AS = [{ id: '', label: 'The army’s classes' }, { id: '1', label: 'Anyone, picked in the pause menu' }];

const loadSavedRules = () => ({ ...USUAL_RULES, ...loadMatch(RULES_KEY) });

// Hunts, hero battles, XL and space have armies of their own.
const mixesArmies = ({ map, mode }) => ['con', 'ctf', '1flag', 'survival'].includes(mode) && !map.includes('spa');

// Survival is a Conquest map with waves of enemies.
const modeQuery = (mode) => (mode === 'survival' ? { mode: 'con', survival: 1 } : { mode });

function rulesQuery(rules, settings) {
  return {
    couch: rules.couch || null,
    teams: (mixesArmies(settings) && rules.teams) || null,
    any_class: (!rules.couch && rules.any_class) || null,
    reinforcements: rules.reinforcements || null,
    time_limit: rules.time_limit || null,
    team_difficulty: rules.first || rules.second
      ? `${rules.first || settings.difficulty},${rules.second || settings.difficulty}`
      : null,
  };
}

function loadSavedSide() {
  const saved = loadMatch(CONQUEST_KEY)?.side;
  return CONQUEST_SIDES.some((s) => s.id === saved) ? saved : 'all';
}

function loadSavedStory() {
  const saved = loadMatch(STORY_KEY)?.id;
  return STORIES.find((s) => s.id === saved) || STORIES[0];
}

function loadSavedKind() {
  const saved = loadMatch(KIND_KEY)?.kind;
  return KINDS.some((k) => k.id === saved) ? saved : 'battle';
}

const gameOf = (meta, mapId) => meta.maps.find((m) => m.id === mapId)?.game || 'bf2';
const mapsOf = (meta, game) => meta.maps.filter((m) => (m.game || 'bf2') === game).sort((a, b) => a.label.localeCompare(b.label));
const labelled = (list, ids) => ids.map((id) => ({ id, label: list.find((item) => item.id === id)?.label || id }));

function modesFor(meta, mapId) {
  const map = meta.maps.find((m) => m.id === mapId);
  return map?.modes || meta.modes.map((m) => m.id);
}

function erasFor(meta, mapId, mode) {
  const map = meta.maps.find((m) => m.id === mapId);
  return map?.mode_eras?.[mode] || map?.eras || meta.eras.map((e) => e.id);
}

// Far more soldiers at once and a race to 350 points. The game has it on three maps, and not in rooms.
const XL_ERAS = { bf2_geo1: ['cw'], bf2_hot1: ['gcw'], bf2_kas2: ['gcw', 'cw'] };

function withXl(meta) {
  return {
    ...meta,
    modes: [...meta.modes, { id: 'xl', label: 'XL' }],
    maps: meta.maps.map((map) => (map.id in XL_ERAS
      ? { ...map, modes: [...map.modes, 'xl'], mode_eras: { ...map.mode_eras, xl: XL_ERAS[map.id] } }
      : map)),
  };
}

function snapSettings(meta, settings, patch) {
  const next = { ...settings, ...patch };
  const modes = modesFor(meta, next.map);
  const mode = modes.includes(next.mode) ? next.mode : modes[0];
  const eras = erasFor(meta, next.map, mode);
  const era = eras.includes(next.era) ? next.era : eras[0];
  return { map: next.map, mode, era };
}

function capitalized(word) {
  return word[0].toUpperCase() + word.slice(1);
}

function Check({ label, checked, disabled, onChange }) {
  return (
    <label className="cod-check">
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={onChange} />
      {label}
    </label>
  );
}

function BattleSettings({ meta, settings, disabled, onChange }) {
  const change = (patch) => onChange(snapSettings(meta, settings, patch));
  const game = gameOf(meta, settings.map);
  return (
    <>
      <div className="cod-picks">
        <Pick label="Game" value={game} options={meta.games} disabled={disabled} onChange={(next) => change({ map: mapsOf(meta, next)[0].id })} />
        <Pick label="Map" value={settings.map} options={mapsOf(meta, game)} disabled={disabled} onChange={(map) => change({ map })} />
        <Pick label="Mode" value={settings.mode} options={labelled(meta.modes, modesFor(meta, settings.map))} disabled={disabled} onChange={(mode) => change({ mode })} />
        <Pick label="Era" value={settings.era} options={labelled(meta.eras, erasFor(meta, settings.map, settings.mode))} disabled={disabled} onChange={(era) => change({ era })} />
        <Pick
          label="Bots"
          value={settings.bots}
          options={BOT_COUNTS.map((n) => ({ id: n, label: n === 0 ? 'No bots' : `${n} bots` }))}
          disabled={disabled}
          onChange={(bots) => onChange({ bots: Number(bots) })}
        />
        <DifficultyPick meta={meta} value={settings.difficulty} disabled={disabled} onChange={onChange} />
      </div>
    </>
  );
}

function CustomRules({ meta, settings, rules, disabled, onChange }) {
  const usual = ERA_ARMIES[settings.era];
  const mixes = mixesArmies(settings);
  const armies = (mixes && rules.teams ? rules.teams.split(',') : usual).map((id) => ARMIES[id]);
  const versus = (pair) => pair.map((id) => ARMIES[id]).join(' vs ');
  const changed = Object.values(rulesQuery(rules, settings)).filter(Boolean).length;
  const skills = [{ id: '', label: `Same (${capitalized(settings.difficulty)})` }, ...meta.difficulties.map((id) => ({ id, label: capitalized(id) }))];
  return (
    <details className="cod-details">
      <summary>Custom rules{changed ? ` (${changed} on)` : ''}</summary>
      <div className="cod-picks">
        {mixes && (
          <Pick
            label="Armies"
            value={rules.teams}
            options={[{ id: '', label: versus(usual) }, ...MIXED_ARMIES.map((id) => ({ id, label: versus(id.split(',')) }))]}
            disabled={disabled}
            onChange={(teams) => onChange({ teams })}
          />
        )}
        {!rules.couch && <Pick label="Play as" value={rules.any_class} options={PLAY_AS} disabled={disabled} onChange={(any_class) => onChange({ any_class })} />}
        <Pick label="Reinforcements" value={rules.reinforcements} options={REINFORCEMENTS} disabled={disabled} onChange={(reinforcements) => onChange({ reinforcements })} />
        <Pick label="Time limit" value={rules.time_limit} options={TIME_LIMITS} disabled={disabled} onChange={(time_limit) => onChange({ time_limit })} />
        <Pick label={`${armies[0]} bots`} value={rules.first} options={skills} disabled={disabled} onChange={(first) => onChange({ first })} />
        <Pick label={`${armies[1]} bots`} value={rules.second} options={skills} disabled={disabled} onChange={(second) => onChange({ second })} />
      </div>
      {changed > 0 && <Button type="button" className="halo-btn" disabled={disabled} onClick={() => onChange(USUAL_RULES)}>Back to the usual rules</Button>}
    </details>
  );
}

function DifficultyPick({ meta, value, disabled, onChange }) {
  return (
    <Pick
      label="Difficulty"
      value={value}
      options={meta.difficulties.map((id) => ({ id, label: capitalized(id) }))}
      disabled={disabled}
      onChange={(difficulty) => onChange({ difficulty })}
    />
  );
}

function storyNote(progress, { unit, missions }, next) {
  if (!progress) return 'Loading your progress…';
  if (progress.failed) return `Your progress did not load, so no ${unit} is marked. Play still goes on where you left off.`;
  if (!next) return `You finished the story. Every ${unit} is here to play again.`;
  if (next === TRAINING) return 'Start with the training, or go straight to any mission.';
  return `${missions.filter((m) => progress.done.has(m.id)).length} of ${missions.length} done. Next: ${next.label} (${next.place}).`;
}

function StoryMissions({ progress, saga, value, disabled, onChange }) {
  const next = progress && !progress.failed && nextMission(progress, saga);
  const tag = (mission) => {
    if (progress?.done.has(mission.id)) return <span className="halo-tag ready">Done</span>;
    return mission === next && <span className="halo-tag host">Next</span>;
  };
  return (
    <>
      <p role="status"><strong>{storyNote(progress, saga, next)}</strong></p>
      <Tiles
        label={capitalized(saga.unit)}
        value={value}
        options={saga.missions.map((m) => ({ ...m, note: <><span>{m === TRAINING ? 'Training' : missionNumber(m.id)} · {m.place}</span> {tag(m)}</> }))}
        disabled={disabled}
        onChange={onChange}
      />
    </>
  );
}

// What a room plays, for people who only look at it.
function roomTitle({ kind, mission, map_label }) {
  if (kind === 'galactic') return 'Galactic Conquest';
  if (kind === 'story') return MISSIONS[mission].label;
  return map_label;
}

function roomFacts({ kind, scenario, mission, mode_label, era_label }) {
  if (kind === 'galactic') return `You fight for the ${CONQUEST_SIDES.find((s) => s.id === scenario).label}`;
  if (kind === 'story') return `Story · ${MISSIONS[mission].place}`;
  return `${mode_label} · ${era_label}`;
}

const roomPath = (code, suffix = '') => `openbf/rooms/${encodeURIComponent(code)}${suffix}`;
const hostOf = (room) => room.members.find((m) => m.is_host);

// The engine takes names of up to 10 printable ASCII characters.
const NAME_LIMIT = 10;
function engineName(name) {
  const plain = name.normalize('NFKD').replace(/[^\s!-~]/g, '').replace(/\s+/g, ' ').trim();
  if (plain.length <= NAME_LIMIT) return plain;
  const wordEnd = plain.lastIndexOf(' ', NAME_LIMIT);
  return plain.slice(0, wordEnd >= 3 ? wordEnd : NAME_LIMIT);
}

function roomNote(room) {
  const host = hostOf(room)?.name || 'the host';
  if (room.status !== 'in_progress') return `Waiting for ${host} to press Play. You go in with everyone else.`;
  if (room.compatible === false) return `This battle runs on a different version of the game, so you can’t join it. You go in when ${host} starts the next one, or you can start your own.`;
  if (!hostOf(room)?.connected) return `Waiting for ${host} to load the battle. You go in when they are ready, or press Play to start loading now.`;
  return guestNote(room);
}

function fitDraft(meta, draft) {
  const map = meta.maps.some((m) => m.id === draft.map) ? draft.map : meta.maps[0].id;
  return { ...draft, ...snapSettings(meta, draft, { map }) };
}

function OpenbfLobby({ session, navigateTo = DEFAULT_NAVIGATE }) {
  const { code = '' } = useParams();
  const navigate = useArcadeNavigate();
  const preview = usePreviewDigest();
  const route = useLocation();
  const { supabase } = useSupabase();
  const coverOf = useArcadeCovers();
  const request = useArcadeRequest(supabase, 'Battlefront');
  const mouse = useMouse(request, session, 'openbf');
  const { begin: beginLoad, stamp } = useArcadeLoad(session, 'shooter');
  const [meta, setMeta] = useState(null);
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [rejoins, setRejoins] = useState(0);
  const [draft, setDraft] = useState(loadSavedDraft);
  const [heroes, setHeroes] = useState(true);
  const [custom, setCustom] = useState(loadSavedRules);
  const [kind, setKind] = useState(loadSavedKind);
  const [side, setSide] = useState(loadSavedSide);
  const [pickedSaga, setPickedSaga] = useState(loadSavedStory);
  const [progress, setProgress] = useState(null);
  const [picked, setPicked] = useState(null);
  const [busy, setBusy] = useState(false);
  const [quickPlaying, setQuickPlaying] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  usePageTitle('Star Wars: Battlefront');

  const roomRules = meta || DEFAULT_META;
  const rules = room ? roomRules : withXl(roomRules);
  const settings = room ? room.settings : fitDraft(rules, draft);
  const playing = room ? room.settings.kind || 'battle' : kind;
  const story = room ? room.is_host && playing === 'story' : !code && kind === 'story';
  const nextIn = (stories) => (progress && !progress.failed ? (nextMission(progress, stories) || stories.missions.find((m) => m !== TRAINING)).id : null);
  const goesOnWith = picked || nextIn(pickedSaga);
  const mission = room ? MISSIONS[room.settings.mission]?.id : goesOnWith;
  const saga = (room && storyOf(mission)) || pickedSaga;
  const missionIndex = MISSIONS.findIndex((m) => m.id === mission);
  // A room always has a mission, also while the player's progress is unknown.
  const roomMission = MISSIONS.findIndex((m) => m.id === (goesOnWith || pickedSaga.missions[0].id));

  const loadProgress = useCallback(async () => {
    try {
      setProgress(storyProgress(await request('matches?game=openbf')));
    } catch {
      setProgress((prev) => prev || { played: new Set(), done: new Set(), failed: true });
    }
  }, [request]);
  useOnReturn(story ? session : null, loadProgress);

  const userId = session?.user?.id;
  const rootRef = useRef(null);
  const couchRef = useRef(custom.couch);
  couchRef.current = custom.couch;
  const enteredRef = useRef({ code: '', seq: 0 });
  const launchingRef = useRef(false);
  const playOnArrivalRef = useRef(false);
  const handledPlayLinkRef = useRef(null);
  const stopPollingRef = useRef(() => null);

  const gameUrl = useCallback(async (load, query, seat = {}) => {
    const launch = await request('sessions', 'POST', { game: 'openbf', version: preview || undefined }, load.nextId());
    load.session();
    if (!launch?.launch_url) throw new Error('Battlefront is not available right now. Try again in a minute.');
    const url = new URL(launch.launch_url);
    Object.entries(query).forEach(([key, value]) => { if (value != null) url.searchParams.set(key, String(value)); });
    url.hash = new URLSearchParams({ ...(launch.profile_token ? { profile: launch.profile_token } : {}), ...seat }).toString();
    return withMouse(url.toString(), 'openbf');
  }, [request, preview]);

  const openGame = useCallback(async (query) => {
    const load = beginLoad('openbf');
    try {
      const url = await gameUrl(load, query);
      saveMatch(KIND_KEY, { kind });
      load.left();
      navigateTo(url);
    } catch (err) {
      load.fail(err);
      throw err;
    }
  }, [beginLoad, gameUrl, navigateTo, kind]);

  const launchRoomInBrowser = useCallback(async (target, stopped = () => false) => {
    if (launchingRef.current) return;
    if (!target.relay?.url || !target.relay?.ticket) throw new Error('This room is not ready for players yet. Try again in a moment.');
    launchingRef.current = true;
    const load = beginLoad('openbf');
    try {
      const { map, mode, era, difficulty, bots, awards, cheats, scenario, mission: index } = target.settings;
      const plays = {
        galactic: { mode: 'galactic', scenario },
        story: { mode: 'campaign', mission: index },
      }[target.settings.kind] || { map, ...modeQuery(mode), era, bots, cheats: cheats == null ? null : cheats ? 'all' : 'none' };
      const relaySeat = {
        relay: target.relay.url,
        relay_ticket: target.relay.ticket,
        role: target.is_host ? 'host' : 'guest',
      };
      if (target.relay.wt?.wt_url && target.relay.wt?.ws_url && target.relay.wt?.ticket) {
        relaySeat.wt_relay = JSON.stringify({
          profile: target.relay.wt.profile || 'peer16',
          wt_url: target.relay.wt.wt_url,
          ws_url: target.relay.wt.ws_url,
          ticket: target.relay.wt.ticket,
          expires_at: target.relay.wt.expires_at,
        });
      }
      const url = await gameUrl(load, {
        play: 1, room: target.code, ...plays, difficulty,
        awards: awards == null ? null : Number(awards),
        players: target.is_host ? 1 : null,
        couch: couchRef.current || null,
        name: engineName(target.members.find((m) => m.user_id === userId)?.name || '') || null,
      }, relaySeat);
      if (stopped()) return;
      if (target.is_host) await request(roomPath(target.code, '/start'), 'POST', undefined, load.nextId());
      const seat = await request(roomPath(target.code, '/launch'), 'POST', undefined, load.nextId()).catch((err) => { if (ROOM_LOST.has(err.status)) throw err; return null; });
      if (stopped()) return;
      if (!target.is_host && seat?.compatible === false) throw new Error('This battle runs on a different version of the game.');
      enteredRef.current = { code: target.code, seq: target.match_seq };
      saveMatch(KIND_KEY, { kind: target.settings.kind || 'battle' });
      load.left();
      navigateTo(url);
    } catch (err) {
      if (!stopped()) load.fail(err);
      throw err;
    } finally {
      launchingRef.current = false;
    }
  }, [beginLoad, gameUrl, navigateTo, request, userId]);

  const launchSoloDirect = useCallback(({ map, mode, era, difficulty, bots, awards, cheats } = draft) => openGame({
    play: 1, kind: 'instant', map, ...modeQuery(mode), era, difficulty, bots, heroes: Number(heroes), dlc_heroes: 1, awards: Number(awards), cheats: cheats ? 'all' : 'none',
    ...rulesQuery(custom, { map, mode, difficulty }),
  }), [draft, heroes, custom, openGame]);

  // The game starts the picked mission. Without a pick it goes on by its own saves, which can be ahead of `next`.
  const launchCampaign = useCallback((pick = pickedSaga === STORIES[0] ? null : { next: MISSIONS.indexOf(pickedSaga.missions[0]) }) => openGame(story
    ? { play: 1, kind: 'campaign', ...pick, difficulty: settings.difficulty }
    : { play: 1, kind: 'galactic', scenario: side, difficulty: settings.difficulty }), [story, pickedSaga, side, settings.difficulty, openGame]);

  const quickPlay = useCallback(async () => {
    setBusy(true); setQuickPlaying(true); setError('');
    try {
      const battle = kind === 'battle';
      // Without the list of rooms a story still goes on alone.
      const { rooms: open = [] } = await request('openbf/rooms').catch((err) => { if (battle) throw err; return {}; });
      const live = open.filter((r) => r.status === 'in_progress' && r.compatible !== false && (r.is_host || hostOf(r)?.connected)
        && (battle || r.is_host || r.members.some((m) => m.user_id === userId)));
      for (const { code: id } of live) {
        try {
          await request(roomPath(id));
        } catch (err) {
          if (ROOM_LOST.has(err.status)) continue;
          throw err;
        }
        playOnArrivalRef.current = true;
        navigate(`/arcade/openbf/${id}`, { replace: true });
        return;
      }
      await (battle ? launchSoloDirect(draft) : launchCampaign());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false); setQuickPlaying(false);
    }
  }, [request, navigate, launchSoloDirect, launchCampaign, kind, draft, userId]);

  useEffect(() => {
    if (!session || !new URLSearchParams(route.search).has('play') || handledPlayLinkRef.current === route.key) return;
    handledPlayLinkRef.current = route.key;
    navigate(route.pathname, { replace: true });
    if (code) playOnArrivalRef.current = true;
    else quickPlay();
  }, [session, code, route.key, route.pathname, route.search, navigate, quickPlay]);

  useEffect(() => {
    if (!session) return undefined;
    let cancelled = false;
    let id = null;
    const refresh = async () => {
      try {
        const [m, list] = await Promise.all([request('openbf/meta'), request('openbf/rooms')]);
        if (cancelled) return;
        setMeta(m);
        setRooms(list.rooms || []);
        if (code) clearInterval(id);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    };
    id = setInterval(refresh, 4000);
    refresh();
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  useEffect(() => {
    setRoom(null);
    setRoomProblem(null);
    if (!session || !code) {
      enteredRef.current = { code: '', seq: 0 };
      playOnArrivalRef.current = false;
      return undefined;
    }
    let cancelled = false;
    let id = null;
    let pending = null;
    const poll = async () => {
      let state;
      try {
        state = await request(roomPath(code));
      } catch (err) {
        if (cancelled) return;
        if (ROOM_LOST.has(err.status)) {
          clearInterval(id);
          setRoom(null);
          setRoomProblem(err);
          setError('');
          setToast('');
        } else {
          setError(err.message);
        }
        return;
      }
      if (cancelled) return;
      setRoom(state);
      // A launch from before the session was refreshed gives up by itself.
      if (launchingRef.current) return;
      const arriving = playOnArrivalRef.current;
      const hostIn = hostOf(state)?.connected;
      if (arriving || enteredRef.current.code !== code) {
        enteredRef.current = { code, seq: arriving || !hostIn ? state.match_seq - 1 : state.match_seq };
      }
      const canEnter = state.is_host ? arriving : hostIn && state.compatible !== false;
      if (state.status === 'in_progress' && canEnter && state.match_seq > enteredRef.current.seq) {
        setToast(arriving ? 'Dropping you into the battle…' : 'The battle is starting…');
        try {
          await launchRoomInBrowser(state, () => cancelled);
        } catch (err) {
          if (cancelled) return;
          setToast('');
          setError(err.message);
          return;
        }
        if (cancelled) return;
      }
      playOnArrivalRef.current = false;
      setError('');
    };
    const tick = () => { pending ??= poll().finally(() => { pending = null; }); };
    const stop = () => { cancelled = true; clearInterval(id); return pending; };
    stopPollingRef.current = stop;
    id = setInterval(tick, 2000);
    tick();
    return stop;
  }, [session, code, request, launchRoomInBrowser, rejoins]);

  const run = async (action) => {
    setBusy(true); setError(''); setToast('');
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  function change(patch) {
    if (room) {
      run(async () => {
        const next = await request(roomPath(room.code), 'PATCH', patch);
        setRoom((prev) => ({ ...prev, ...next }));
      });
      return;
    }
    const next = { ...draft, ...patch };
    saveMatch(DRAFT_KEY, next);
    setDraft(next);
  }

  function pickKind(next) {
    if (!room) setKind(next);
    else if (next === 'story') change({ kind: next, mission: roomMission });
    else change({ kind: next });
  }

  function pickMission(id) {
    if (room) change({ mission: MISSIONS.findIndex((m) => m.id === id) });
    else setPicked(id);
  }

  function pickSaga(id) {
    const chosen = STORIES.find((s) => s.id === id);
    saveMatch(STORY_KEY, { id });
    setPickedSaga(chosen);
    setPicked(null);
    if (room) pickMission(nextIn(chosen) || chosen.missions[0].id);
  }

  const running = room?.status === 'in_progress';
  const waitingForHost = Boolean(room) && !room.is_host && (!running || room.compatible === false);
  const playLabel = room || !story || !mission ? 'Play' : mission === TRAINING.id ? 'Play training' : `Play ${saga.unit} ${missionNumber(mission)}`;
  function play() {
    if (room) run(() => launchRoomInBrowser(room));
    else if (kind !== 'battle') run(() => launchCampaign(mission ? { [picked ? 'mission' : 'next']: missionIndex } : pickedSaga === STORIES[0] ? { story: 'rise' } : undefined));
    else run(() => launchSoloDirect(settings));
  }

  const invite = () => run(async () => {
    const plays = { kind, scenario: side, mission: roomMission };
    let id = room?.code;
    if (!id) {
      const mine = (await request('openbf/rooms')).rooms?.find((r) => r.is_host);
      const next = { ...fitDraft(roomRules, settings), ...plays };
      if (mine?.status === 'in_progress') id = mine.code;
      else id = (await (mine ? request(roomPath(mine.code), 'PATCH', next) : request('openbf/rooms', 'POST', next))).code;
    }
    const link = `${window.location.origin}/arcade/openbf/${id}?play=1`;
    if (!room) navigate(`/arcade/openbf/${id}`);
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
    navigate('/arcade/openbf');
  });

  const copyTicket = () => run(async () => {
    const ticket = JSON.stringify(room.relay);
    setToast(await copyText(ticket) ? 'Room ticket copied.' : ticket);
  });

  const changeRules = (patch) => {
    const next = { ...custom, ...patch };
    saveMatch(RULES_KEY, next);
    setCustom(next);
  };

  const { pads, anyConnected: padsConnected, confirmingBack } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: () => { if (!busy && meta && !waitingForHost && !roomProblem && (!code || room)) play(); },
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? '/arcade/openbf' : '/arcade'); },
  });

  const openRooms = !room && (
    <OpenRooms
      base="/arcade/openbf"
      rooms={rooms}
      describe={(r) => `${roomTitle(r.settings)} · ${roomFacts(r.settings)}${r.compatible === false ? ' · different version' : ''}`}
      linkSuffix={(r) => (r.status === 'in_progress' ? '?play=1' : '')}
      onJoinCode={(id) => navigate(`/arcade/openbf/${encodeURIComponent(id)}`)}
    />
  );

  return (
    <main className="halo-lobby-page cod-lobby-page openbf-lobby-page" ref={rootRef}>
      <LobbyBar title="Star Wars: Battlefront" />

      <div className="halo-lobby-wrap">
        <header className={`cod-hero ${session ? 'cod-hero-small' : ''}`}>
          <div>
            <p className="cod-hero-game">Star Wars</p>
            <h1>Battlefront</h1>
            <p className="cod-hero-lede">
              Forty maps from both classic Battlefront games, on the ground and in space. Play with bots, friends or both, or fight
              through the stories of both games.
            </p>
          </div>
          <figure className="cod-hero-art"><ModeArt mode="openbf" thumb={coverOf('openbf')} /></figure>
        </header>

        {error && <div className="halo-error" role="alert">{error}{stamp(error)}</div>}
        {confirmingBack && <p className="halo-toast" role="status">Press B again to {room?.is_host ? 'close' : 'leave'} this room.</p>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening Battlefront…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Star Wars: Battlefront" />
        ) : quickPlaying ? (
          <section className="halo-card halo-card-live" role="status">
            <h2>Getting you into a battle…</h2>
            {kind === 'battle' && <p>If friends are playing you join them. Otherwise you start your last battle.</p>}
          </section>
        ) : roomProblem ? (
          <section className="halo-card">
            <h2>{roomProblem.status === 404 ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.status === 404
                ? 'Rooms close when the host leaves or the server restarts. You can still start your own battle.'
                : roomProblem.message}
            </p>
            <div className="halo-lobby-actions">
              <Link to="/arcade/openbf" className="halo-btn halo-btn-primary" onClick={() => setKind('battle')}>Start your own battle</Link>
              {roomProblem.code === KICKED && <Button type="button" className="halo-btn" onClick={rejoin} disabled={busy}>Join again</Button>}
            </div>
          </section>
        ) : code && !room ? (
          <section className="halo-card"><p>Joining room <code>{code}</code>…</p></section>
        ) : (
          <div className="halo-grid cod-columns">
            <section className="halo-card halo-card-live" aria-label="Battle">
              {(!room || room.is_host) && (
                <SegmentedControl
                  className="cod-modes"
                  aria-label="Kind of battle"
                  value={playing}
                  disabled={busy}
                  onValueChange={(next) => { if (next) pickKind(next); }}
                >
                  {KINDS.map(({ id, label }) => <SegmentedControlItem key={id} value={id}>{label}</SegmentedControlItem>)}
                </SegmentedControl>
              )}
              {room && !room.is_host ? (
                <>
                  <h2>{roomTitle(settings)}</h2>
                  <p>{roomFacts(settings)} · {capitalized(settings.difficulty)}</p>
                  <p>{roomNote(room)}</p>
                  {room.compatible === false && <Link to="/arcade/openbf" className="halo-btn" onClick={() => setKind('battle')}>Start your own battle</Link>}
                </>
              ) : playing === 'galactic' ? (
                <>
                  <p>
                    Take the galaxy planet by planet, {room ? 'together with your party. The host’s campaign' : 'on your own or with friends. Your campaign'} saves
                    after every battle, and Play goes on from there.
                  </p>
                  <div className="cod-picks">
                    <Pick
                      label="Side"
                      value={room ? settings.scenario : side}
                      options={CONQUEST_SIDES}
                      disabled={busy}
                      onChange={(next) => { saveMatch(CONQUEST_KEY, { side: next }); setSide(next); if (room) change({ scenario: next }); }}
                    />
                    <DifficultyPick meta={rules} value={settings.difficulty} disabled={busy} onChange={change} />
                  </div>
                </>
              ) : story ? (
                <>
                  <p>{saga.about}, one {saga.unit} at a time, {room ? 'side by side with your party' : 'on your own or with friends'}.</p>
                  <div className="cod-picks">
                    <Pick label="Story" value={saga.id} options={STORIES} disabled={busy} onChange={pickSaga} />
                    <DifficultyPick meta={rules} value={settings.difficulty} disabled={busy} onChange={change} />
                  </div>
                  <StoryMissions progress={progress} saga={saga} value={mission} disabled={busy} onChange={pickMission} />
                </>
              ) : (
                <>
                  <BattleSettings meta={rules} settings={settings} disabled={busy || !meta} onChange={change} />
                  <div className="cod-checks">
                    {!room && <Check label="Heroes" checked={heroes} disabled={busy} onChange={setHeroes} />}
                    <Check label="Awards" checked={settings.awards} disabled={busy} onChange={(awards) => change({ awards })} />
                    <Check label="Cheats" checked={settings.cheats} disabled={busy} onChange={(cheats) => change({ cheats })} />
                  </div>
                  {!room && (
                    <CustomRules
                      meta={rules}
                      settings={settings}
                      rules={custom}
                      disabled={busy}
                      onChange={changeRules}
                    />
                  )}
                </>
              )}
              <div className="cod-picks">
                <Pick
                  label="On this screen"
                  value={custom.couch}
                  options={COUCH}
                  disabled={busy}
                  onChange={(couch) => changeRules({ couch })}
                />
              </div>
              {room?.is_host && room.compatible === false && <p>The game was updated after you started this battle, so friends can’t join it. Press Play to start it again on the new version.</p>}
              <Button type="button" className="halo-btn halo-btn-primary cod-play" onClick={play} disabled={busy || !meta || waitingForHost}>
                {busy ? 'Starting…' : waitingForHost ? 'Waiting for the host' : playLabel}
              </Button>
              {running && room.is_host && (
                <div className="halo-lobby-actions">
                  <Button type="button" className="halo-btn" onClick={play} disabled={busy}>Restart with these settings</Button>
                </div>
              )}
              {!waitingForHost && <p>Goes straight in. The first time you play a map, its files download from your Cozy Fridge.</p>}
            </section>
            <div className="cod-lobby-stack">
              {!room && (
                <OpenbfDaily request={request} session={session} busy={busy} onPlay={(battle) => run(() => openGame({ play: 1, kind: 'instant', heroes: 1, dlc_heroes: 1, awards: 1, cheats: 'none', ...battle }))} />
              )}
              <PartyPanel room={room} bots={playing === 'battle' ? room?.settings.bots : 0} busy={busy || !meta} onInvite={invite} onKick={kick} onLeave={leaveRoom}>
                {padsConnected && <p>Controllers: {pads.map((pad) => `P${pad.slot} · ${pad.name}`).join(', ')}</p>}
                {openRooms}
                {room?.relay && (
                  <details>
                    <summary>Playing in the desktop app?</summary>
                    {room.relay.wt
                      ? <p>This room uses the browser’s faster connection, which the desktop app doesn’t have yet. Play it here.</p>
                      : <Button type="button" className="halo-btn" onClick={copyTicket} disabled={busy}>Copy room ticket</Button>}
                  </details>
                )}
              </PartyPanel>
              {mouse && (
                <section className="halo-card" aria-label="Mouse">
                  <h2>Mouse</h2>
                  <MouseSetting {...mouse} />
                </section>
              )}
              {!room && (
                <section className="halo-card" aria-label="Saves and maps">
                  <h2>Your saves and maps</h2>
                  <p>The game’s start page has your saves and the maps you have downloaded.</p>
                  <div className="halo-lobby-actions">
                    <Button type="button" className="halo-btn" onClick={() => run(() => openGame({}))} disabled={busy}>Open the start page</Button>
                  </div>
                </section>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}

export default perArcadeAccount(OpenbfLobby);
