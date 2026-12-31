import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { registerPageAgent } from '@/components/ui/agent';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeNavigate, usePreviewDigest } from './PackagePreview.jsx';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import { webBundleHash } from './playerOrigin.js';
import { useCouchGamepads } from './useCouchGamepads.js';
import { useOrbitalChoirMusic } from './haloMusic.js';
import {
  ControlsPanel, OpenRooms, PartyPanel, Pick, ROOM_LOST, Tiles, copyText, loadMatch, saveMatch, useArcadeRequest, useMouse, usePageTitle,
} from './codLobby.jsx';
import { withMouse } from './mouse.js';
import './halo-lobby.css';
import './cod-lobby.css';

const MATCH_KEY = 'arcade.halo.match';
const MISSION_KEY = 'arcade.halo.mission';
const DEFAULT_META = {
  maps: [
    { id: 'bloodgulch', label: 'Blood Gulch' },
    { id: 'hangemhigh', label: "Hang 'Em High" },
    { id: 'sidewinder', label: 'Sidewinder' },
    { id: 'beavercreek', label: 'Battle Creek' },
    { id: 'chillout', label: 'Chill Out' },
    { id: 'damnation', label: 'Damnation' },
    { id: 'prisoner', label: 'Prisoner' },
    { id: 'wizard', label: 'Wizard' },
    { id: 'longest', label: 'Longest' },
    { id: 'ratrace', label: 'Rat Race' },
    { id: 'boardingaction', label: 'Boarding Action' },
    { id: 'carousel', label: 'Derelict' },
    { id: 'putput', label: 'Chiron TL-34' },
  ],
  gametypes: [
    { id: 'slayer', label: 'Slayer' },
    { id: 'team_slayer', label: 'Team Slayer' },
    { id: 'ctf', label: 'Capture the Flag' },
    { id: 'king', label: 'King of the Hill' },
    { id: 'oddball', label: 'Oddball' },
  ],
  bot_skills: ['recruit', 'easy', 'normal', 'heroic', 'veteran', 'legendary'],
};
const DEFAULT_SETTINGS = { map: 'bloodgulch', gametype: 'slayer', bots_count: 6, bots_skill: 'normal', phone_aim_help: true };
const BOT_COUNTS = [0, 3, 6, 8, 10, 12, 16, 20, 24];
const SCREENS = [
  { id: 1, label: 'Just me' },
  { id: 2, label: '2 players, split screen' },
  { id: 3, label: '3 players, split screen' },
  { id: 4, label: '4 players, split screen' },
];
const MISSIONS = [
  { id: 'a10', label: 'The Pillar of Autumn' },
  { id: 'a30', label: 'Halo' },
  { id: 'a50', label: 'The Truth and Reconciliation' },
  { id: 'b30', label: 'The Silent Cartographer' },
  { id: 'b40', label: 'Assault on the Control Room' },
  { id: 'c10', label: '343 Guilty Spark' },
  { id: 'c20', label: 'The Library' },
  { id: 'c40', label: 'Two Betrayals' },
  { id: 'd20', label: 'Keyes' },
  { id: 'd40', label: 'The Maw' },
];
const COOP_DIFFICULTIES = [
  { id: 'easy', label: 'Easy' },
  { id: 'normal', label: 'Normal' },
  { id: 'heroic', label: 'Heroic' },
  { id: 'legendary', label: 'Legendary' },
];
const AIM_HELP = [{ id: 'on', label: 'On' }, { id: 'off', label: 'Off for everyone' }];

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Click to capture the mouse'],
  ['Fire', 'Left click'],
  ['Crouch', 'C'],
  ['Pause', 'Esc'],
];

function openGame(url) {
  rememberGame('halo-ce');
  window.location.assign(url);
}

function fitSettings(meta, saved) {
  const next = { ...DEFAULT_SETTINGS, ...saved };
  return {
    map: meta.maps.some((m) => m.id === next.map) ? next.map : meta.maps[0].id,
    gametype: meta.gametypes.some((g) => g.id === next.gametype) ? next.gametype : meta.gametypes[0].id,
    bots_count: BOT_COUNTS.includes(next.bots_count) ? next.bots_count : DEFAULT_SETTINGS.bots_count,
    bots_skill: meta.bot_skills.includes(next.bots_skill) ? next.bots_skill : DEFAULT_SETTINGS.bots_skill,
    phone_aim_help: next.phone_aim_help !== false,
  };
}

const roomPath = (code, suffix = '') => `halo/rooms/${encodeURIComponent(code)}${suffix}`;
const difficultyLabel = (settings) => settings.difficulty_label
  || COOP_DIFFICULTIES.find((d) => d.id === settings.difficulty)?.label
  || 'Normal';
const matchName = (settings) => (
  settings.gametype === 'coop'
    ? `${settings.map_label} · ${settings.gametype_label || 'Campaign Co-op'} · ${difficultyLabel(settings)}`
    : `${settings.map_label} · ${settings.gametype_label}`
);
const people = (count) => `${count} ${count === 1 ? 'player' : 'players'}`;

function HaloLobby({ session, navigateTo = openGame }) {
  const { code = '' } = useParams();
  const navigate = useArcadeNavigate();
  const preview = usePreviewDigest();
  const route = useLocation();
  const { supabase } = useSupabase();
  const coverOf = useArcadeCovers();
  const request = useArcadeRequest(supabase, 'Halo');
  const mouse = useMouse(request, session, 'halo-ce');
  const [meta, setMeta] = useState(DEFAULT_META);
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [draft, setDraft] = useState(() => loadMatch(MATCH_KEY));
  const [game, setGame] = useState('multiplayer');
  const [mission, setMission] = useState(() => MISSIONS.find((m) => m.id === loadMatch(MISSION_KEY)?.id)?.id || 'a10');
  const [difficulty, setDifficulty] = useState(() => {
    const saved = loadMatch(MISSION_KEY)?.difficulty;
    return COOP_DIFFICULTIES.some((d) => d.id === saved) ? saved : 'normal';
  });
  const [localPlayers, setLocalPlayers] = useState(1);
  const [pendingAction, setPendingAction] = useState(false);
  const [quickPlaying, setQuickPlaying] = useState(false);
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [inviteMessage, setInviteMessage] = useState(null);
  const [joining, setJoining] = useState(false);
  const busy = pendingAction || joining;
  const rootRef = useRef(null);
  const polledCodeRef = useRef(null);
  const sentPlayersRef = useRef(null);
  const launchedSeqRef = useRef(null);
  const sawWaitingRef = useRef(false);
  const playOnArrivalRef = useRef(null);
  const handledPlayLinkRef = useRef(null);
  const stopPollingRef = useRef(() => null);
  const music = useOrbitalChoirMusic();
  usePageTitle('Halo: Combat Evolved');
  useEffect(() => registerPageAgent(), []);

  const missions = meta.missions?.length ? meta.missions : MISSIONS;
  const coopDifficulties = meta.coop_difficulties?.length ? meta.coop_difficulties : COOP_DIFFICULTIES;
  const settings = room ? { ...DEFAULT_SETTINGS, ...room.settings } : fitSettings(meta, draft);
  const running = room?.status === 'in_progress';
  const host = room?.members.find((m) => m.is_host);
  const waitingForHost = Boolean(room) && !running && !room.is_host;
  const liveRoom = rooms.find((r) => r.status === 'in_progress');
  const roomIsCoop = room?.settings?.gametype === 'coop';
  const campaign = !room && game === 'campaign';
  const activeGame = room ? (roomIsCoop ? 'campaign' : 'multiplayer') : game;
  const roomMission = missions.some((m) => m.id === room?.settings?.map) ? room.settings.map : mission;
  const roomDifficulty = coopDifficulties.some((d) => d.id === room?.settings?.difficulty) ? room.settings.difficulty : difficulty;

  const run = useCallback(async (action) => {
    setPendingAction(true);
    setError('');
    setInviteMessage(null);
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setPendingAction(false);
    }
  }, []);

  const enter = useCallback((match) => {
    if (!match.launch_url) throw new Error('Halo is not available right now. Try again in a minute.');
    launchedSeqRef.current = match.match_seq;
    navigateTo(withMouse(match.launch_url, 'halo-ce'));
  }, [navigateTo]);

  const createRoom = () => request(
    'halo/rooms',
    'POST',
    campaign
      ? {
        gametype: 'coop',
        map: mission,
        difficulty,
        phone_aim_help: settings.phone_aim_help,
        local_players: localPlayers,
      }
      : { ...settings, local_players: localPlayers },
  );

  const startMatch = () => run(async () => {
    const started = await request(roomPath(room.code, '/start'), 'POST');
    setRoom((prev) => ({ ...prev, ...started }));
    enter(started);
  });

  const joinMatch = () => run(async () => {
    if (room.launch_url && !room.needs_relaunch) {
      enter(room);
      return;
    }
    const joined = await request(roomPath(room.code, '/join'), 'POST');
    setRoom((prev) => ({ ...prev, ...joined }));
    enter(joined);
  });

  const openHalo = (query = {}) => run(async () => {
    const launch = await request('sessions', 'POST', { game: 'halo-ce', version: preview || undefined });
    if (!launch?.launch_url) throw new Error('Halo is not available right now. Try again in a minute.');
    const url = new URL(launch.launch_url);
    Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));
    url.hash = new URLSearchParams(webBundleHash(launch)).toString();
    navigateTo(withMouse(url.toString(), 'halo-ce'));
  });

  const playSolo = () => openHalo({
    play: '1',
    map: settings.map,
    gametype: settings.gametype,
    bots: settings.bots_count,
    skill: settings.bots_skill,
    teams: 'even',
    ...(localPlayers > 1 && { couch: localPlayers }),
    ...(settings.phone_aim_help === false && { aimhelp: 'off' }),
  });
  const playSoloRef = useRef(playSolo);
  playSoloRef.current = playSolo;

  const canPlay = Boolean(session) && !busy && !waitingForHost && !(room && !running && room.server_busy_room) && (!code || Boolean(room));
  function play() {
    if (!canPlay) return;
    if (campaign) {
      openHalo({
        play: '1',
        mode: 'campaign',
        mission,
        ...(localPlayers > 1 && { couch: Math.min(localPlayers, 2) }),
      });
    } else if (!room) playSolo();
    else if (running) joinMatch();
    else startMatch();
  }

  const leaveRoom = () => run(async () => {
    await stopPollingRef.current();
    await request(roomPath(room.code, '/leave'), 'POST').catch(() => {});
    navigate('/arcade/halo');
  });

  const { pads, confirmingBack, testRumble } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: play,
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? '/arcade/halo' : '/arcade'); },
  });

  useEffect(() => {
    if (pads.length > 1) setLocalPlayers((prev) => Math.max(prev, Math.min(4, pads.length)));
  }, [pads.length]);

  const member = room?.members.find((m) => m.user_id === session?.user?.id);
  const joinedCode = member && room.code === code ? code : null;
  const readReservedPlayers = useEffectEvent(() => member?.local_players ?? 1);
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
        const next = await request(roomPath(joinedCode, '/ready'), 'POST', { local_players: localPlayers });
        if (sentPlayersRef.current !== sent) return;
        setRoom((prev) => prev?.code === joinedCode
          ? { ...prev, members: next.members, total_human_players: next.total_human_players }
          : prev);
      } catch (err) {
        if (sentPlayersRef.current !== sent) return;
        sent.count = readReservedPlayers();
        setLocalPlayers(sent.count);
        setError(err.message);
      }
    });
  }, [joinedCode, localPlayers, request]);

  useEffect(() => {
    if (!session || !new URLSearchParams(route.search).has('play') || handledPlayLinkRef.current === route.key) return;
    handledPlayLinkRef.current = route.key;
    navigate(route.pathname, { replace: true });
    if (code) playOnArrivalRef.current = code;
    else {
      setQuickPlaying(true);
      playSoloRef.current().finally(() => setQuickPlaying(false));
    }
  }, [session, code, route.key, route.pathname, route.search, navigate]);

  useEffect(() => {
    if (!session) return undefined;
    let cancelled = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const [m, list] = await Promise.all([request('halo/meta'), code ? null : request('halo/rooms')]);
        if (cancelled) return;
        setMeta(m);
        if (list) setRooms(list.rooms || []);
        if (!code) setPollError('');
      } catch (err) {
        if (!cancelled && !code) setPollError(err.message);
      } finally {
        pending = false;
      }
    };
    refresh();
    const id = code ? null : setInterval(refresh, 4000);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  useEffect(() => {
    if (!session || !code || polledCodeRef.current !== code) {
      polledCodeRef.current = session ? code : null;
      sawWaitingRef.current = false;
      launchedSeqRef.current = null;
      setRoom(null);
      setRoomProblem(null);
      setPollError('');
      setError('');
    }
    setJoining(false);
    if (!session || !code) {
      playOnArrivalRef.current = null;
      setInviteMessage(null);
      return undefined;
    }
    let cancelled = false;
    let id = null;
    let pending = null;
    const poll = async () => {
      try {
        const state = await request(roomPath(code));
        if (cancelled) return;
        setRoom(state);
        setRoomProblem(null);
        setPollError('');
        if (state.status === 'waiting') {
          sawWaitingRef.current = true;
          playOnArrivalRef.current = null;
        } else if (playOnArrivalRef.current === code) {
          playOnArrivalRef.current = null;
          setJoining(true);
          try {
            const match = state.launch_url ? state : await request(roomPath(code, '/join'), 'POST');
            if (!cancelled) enter(match);
          } catch (err) {
            if (!cancelled) setError(err.message);
          } finally {
            if (!cancelled) setJoining(false);
          }
        } else if (state.launch_url && sawWaitingRef.current && launchedSeqRef.current !== state.match_seq) {
          enter(state);
        }
      } catch (err) {
        if (cancelled) return;
        setJoining(false);
        if (ROOM_LOST.has(err.status)) {
          clearInterval(id);
          setRoom(null);
          setRoomProblem(err);
        } else {
          setPollError(err.message);
        }
      }
    };
    const tick = () => { pending ??= poll().finally(() => { pending = null; }); };
    const stop = () => { cancelled = true; clearInterval(id); return pending; };
    stopPollingRef.current = stop;
    id = setInterval(tick, 1800);
    tick();
    return stop;
  }, [session, code, request, enter]);

  const patchRoom = (patch) => run(async () => {
    const updated = await request(roomPath(room.code), 'PATCH', patch);
    setRoom((prev) => ({ ...prev, ...updated }));
  });

  function change(patch) {
    const next = fitSettings(meta, { ...settings, ...patch });
    saveMatch(MATCH_KEY, next);
    setDraft(next);
    if (!room) return;
    patchRoom(patch);
  }

  function changeGameMode(next) {
    if (!next) return;
    if (!room) {
      setGame(next);
      return;
    }
    if (!room.is_host) return;
    if (next === 'campaign' && !roomIsCoop) {
      patchRoom({ gametype: 'coop', map: mission, difficulty });
    } else if (next === 'multiplayer' && roomIsCoop) {
      const mp = fitSettings(meta, draft);
      patchRoom({ gametype: mp.gametype, map: mp.map });
    }
  }

  function changeMission(id) {
    const nextDiff = roomIsCoop ? roomDifficulty : difficulty;
    saveMatch(MISSION_KEY, { id, difficulty: nextDiff });
    setMission(id);
    if (roomIsCoop && room?.is_host) patchRoom({ map: id });
  }

  function changeDifficulty(nextDifficulty) {
    const nextMission = roomIsCoop ? roomMission : mission;
    saveMatch(MISSION_KEY, { id: nextMission, difficulty: nextDifficulty });
    setDifficulty(nextDifficulty);
    if (roomIsCoop && room?.is_host) patchRoom({ difficulty: nextDifficulty });
  }

  const endMatch = () => run(async () => {
    const next = await request(roomPath(room.code, '/end'), 'POST');
    setRoom((prev) => ({ ...prev, ...next, launch_url: null }));
  });

  const invite = () => run(async () => {
    const id = room ? room.code : (await createRoom()).code;
    const link = `${window.location.origin}/arcade/halo/${id}?play=1`;
    if (!room) navigate(`/arcade/halo/${id}`);
    setInviteMessage({ code: id, text: await copyText(link) ? 'Invite link copied.' : link });
  });

  const screens = (
    <Pick label="On this screen" value={localPlayers} options={SCREENS} disabled={busy} onChange={(count) => setLocalPlayers(Number(count))} />
  );

  return (
    <main className="halo-lobby-page cod-lobby-page halo-ce-page" ref={rootRef}>
      <LobbyBar title="Halo: Combat Evolved" />

      <div className="halo-lobby-wrap">
        <header className={`cod-hero ${session ? 'cod-hero-small' : ''}`}>
          <div>
            <p className="cod-hero-game">Halo</p>
            <h1>Combat Evolved</h1>
            <p className="cod-hero-lede">
              Thirteen multiplayer maps with bots, friends or both, and up to four players on one screen. The whole campaign is here too.
            </p>
          </div>
          <figure className="cod-hero-art"><ModeArt mode="halo-ce" thumb={coverOf('halo-ce')} /></figure>
        </header>

        {(error || pollError) && <div className="halo-error" role="alert">{error || pollError}</div>}
        {confirmingBack && <p className="halo-toast" role="status">Press B again to leave this room.</p>}
        {joining && <p className="halo-toast" role="status">Dropping you into the match…</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening Halo…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Halo: Combat Evolved" />
        ) : quickPlaying ? (
          <section className="halo-card halo-card-live" role="status">
            <h2>Getting you into a match…</h2>
          </section>
        ) : roomProblem ? (
          <section className="halo-card">
            <h2>{roomProblem.status === 404 ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.status === 404
                ? 'Rooms close when everyone leaves or the server restarts. You can still start your own match.'
                : roomProblem.message}
            </p>
            <Link to="/arcade/halo" className="halo-btn halo-btn-primary">Start your own match</Link>
          </section>
        ) : code && !room ? (
          <section className="halo-card">
            <p role="status">{pollError ? 'Retrying' : 'Joining'} room <code>{code}</code>…</p>
            <Link to="/arcade/halo" className="halo-btn">Back to Halo</Link>
          </section>
        ) : (
          <Tabs defaultValue="play" className="cod-tabs">
            <TabsList aria-label="Halo: Combat Evolved">
              <TabsTab value="play">Play</TabsTab>
              <TabsTab value="controls">Controls</TabsTab>
            </TabsList>

            <TabsPanel value="play" className="halo-grid">
              <section className="halo-card halo-card-live" aria-label="Match">
                {(!room || room.is_host) && (
                  <SegmentedControl className="cod-modes" aria-label="Game" value={activeGame} disabled={busy} onValueChange={changeGameMode}>
                    <SegmentedControlItem value="multiplayer">Multiplayer</SegmentedControlItem>
                    <SegmentedControlItem value="campaign">{room ? 'Campaign Co-op' : 'Campaign'}</SegmentedControlItem>
                  </SegmentedControl>
                )}
                <Button type="button" className="halo-btn halo-btn-primary cod-play" onClick={play} disabled={!canPlay}>
                  {busy ? 'Please wait…' : waitingForHost ? 'Waiting for the host' : 'Play'}
                </Button>
                {campaign ? (
                  <>
                    <Tiles label="Mission" value={mission} options={missions} disabled={busy} onChange={changeMission} />
                    <div className="cod-picks">{screens}</div>
                    {localPlayers > 2 && <p>Local campaign split screen supports up to 2 players on one screen.</p>}
                  </>
                ) : room && !room.is_host ? (
                  <>
                    <h2>{matchName(settings)}</h2>
                    <p>
                      {running
                        ? (room.needs_relaunch ? 'Press Play to wake the server and rejoin.' : 'The match is on. You can join now.')
                        : `Waiting for ${host?.name || 'the host'} to press Play. You go in with everyone else.`}
                    </p>
                    <div className="cod-picks">{screens}</div>
                  </>
                ) : roomIsCoop ? (
                  <>
                    <Tiles label="Mission" value={roomMission} options={missions} disabled={busy} onChange={changeMission} />
                    <div className="cod-picks">
                      <Pick label="Difficulty" value={roomDifficulty} options={coopDifficulties} disabled={busy} onChange={changeDifficulty} />
                      {screens}
                      <Pick
                        label="Phone aim help"
                        value={settings.phone_aim_help === false ? 'off' : 'on'}
                        options={AIM_HELP}
                        disabled={busy}
                        onChange={(value) => patchRoom({ phone_aim_help: value === 'on' })}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <Tiles label="Map" value={settings.map} options={meta.maps} disabled={busy} onChange={(map) => change({ map })} />
                    <div className="cod-picks">
                      <Pick label="Mode" value={settings.gametype} options={meta.gametypes} disabled={busy} onChange={(gametype) => change({ gametype })} />
                      <Pick
                        label="Bots"
                        value={settings.bots_count}
                        options={BOT_COUNTS.map((n) => ({ id: n, label: n === 0 ? 'No bots' : `${n} bots` }))}
                        disabled={busy}
                        onChange={(count) => change({ bots_count: Number(count) })}
                      />
                      {settings.bots_count > 0 && (
                        <Pick
                          label="Bot skill"
                          value={settings.bots_skill}
                          options={meta.bot_skills.map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }))}
                          disabled={busy}
                          onChange={(skill) => change({ bots_skill: skill })}
                        />
                      )}
                      {screens}
                      <Pick
                        label="Phone aim help"
                        value={settings.phone_aim_help === false ? 'off' : 'on'}
                        options={AIM_HELP}
                        disabled={busy}
                        onChange={(value) => change({ phone_aim_help: value === 'on' })}
                      />
                    </div>
                  </>
                )}
                {!room && !campaign && liveRoom && (
                  <p>
                    <strong>{matchName(liveRoom.settings)} is on right now with {people(liveRoom.total_human_players ?? liveRoom.member_count)}.</strong>{' '}
                    <Link to={`/arcade/halo/${liveRoom.code}?play=1`}>Join that match</Link>
                  </p>
                )}
                {room && !running && room.server_busy_room && (
                  <p>
                    Another room is using the match server.{' '}
                    <Link to={`/arcade/halo/${room.server_busy_room}?play=1`}>Join that match</Link> or wait for it to end.
                  </p>
                )}
                {running && room.is_host && (
                  <div className="halo-lobby-actions">
                    <Button type="button" className="halo-btn" onClick={startMatch} disabled={busy}>Restart with these settings</Button>
                    <Button type="button" className="halo-btn" data-agent-confirm="End the match for everyone" onClick={endMatch} disabled={busy}>End match</Button>
                  </div>
                )}
                {(campaign || roomIsCoop) && <p>Each mission is a 70 to 180 MB download the first time you play it.</p>}
                {!campaign && !waitingForHost && (
                  <p>
                    {room && !running
                      ? 'Everyone in the room goes in together, and late friends can still join.'
                      : 'Goes straight into the match. The first time you play a map it takes a little longer to load.'}
                  </p>
                )}
              </section>
              {campaign ? (
                <section className="halo-card" aria-label="Saves">
                  <h2>Saves and split screen</h2>
                  <p>Halo’s start page has your saves, and its menu continues from your last checkpoint or adds a second player on this screen.</p>
                  <div className="halo-lobby-actions">
                    <Button type="button" className="halo-btn halo-btn-gold" onClick={invite} disabled={busy}>Invite friends</Button>
                    <Button type="button" className="halo-btn" onClick={() => openHalo()} disabled={busy}>Open the start page</Button>
                  </div>
                </section>
              ) : (
                <PartyPanel
                  room={room}
                  count={room && people(room.total_human_players ?? room.member_count)}
                  bots={roomIsCoop ? 0 : room?.settings.bots_count}
                  leaveLabel="Leave room"
                  busy={busy}
                  onInvite={invite}
                  onLeave={leaveRoom}
                >
                  {room && inviteMessage?.code === room.code && <p className="halo-toast" role="status">{inviteMessage.text}</p>}
                  {pads.length > 0 && <p>Controllers: {pads.map((pad) => `P${pad.slot} · ${pad.name}`).join(', ')}</p>}
                  {!room && (
                    <OpenRooms
                      base="/arcade/halo"
                      rooms={rooms}
                      describe={(r) => matchName(r.settings)}
                      linkSuffix={(r) => (r.status === 'in_progress' ? '?play=1' : '')}
                      onJoinCode={(id) => navigate(`/arcade/halo/${encodeURIComponent(id)}`)}
                    />
                  )}
                </PartyPanel>
              )}
            </TabsPanel>

            <TabsPanel value="controls">
              <ControlsPanel mouse={mouse} keys={KEYS}>
                <h2>Controllers</h2>
                <p>
                  Plug in up to four Xbox, PlayStation or Switch controllers and press a button on each so the browser sees them. They also work on
                  this page: the D-pad moves, A picks and Start plays. In a match, choose Add Player on the join screen to bring in the others, or
                  press Space there to give the keyboard and the controller a player each.
                </p>
                <div className="halo-lobby-actions">
                  {pads.length > 0 && <Button type="button" className="halo-btn" onClick={testRumble}>Test rumble</Button>}
                  <Button type="button" className="halo-btn" onClick={music.toggle} aria-pressed={music.playing}>Lobby music</Button>
                </div>
                <h2>Phone</h2>
                <p>Your left thumb moves and your right thumb aims. Double-tap and hold to shoot while you aim.</p>
              </ControlsPanel>
            </TabsPanel>
          </Tabs>
        )}
      </div>
    </main>
  );
}

export default perArcadeAccount(HaloLobby);
