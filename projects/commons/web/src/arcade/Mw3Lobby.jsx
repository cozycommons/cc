import React, { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { registerPageAgent } from '@/components/ui/agent';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeNavigate, usePreviewDigest } from './PackagePreview.jsx';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { MW3_MAPS } from './games';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import { webBundleHash } from './playerOrigin.js';
import { STREAKS, WEAPONS, progressFor, readProfile, withWeapon } from './mw3Progress.js';
import {
  ControlsPanel, KICKED, MAP_SETTLE_MS, OpenRooms, PartyPanel, Pick, RankBar, Tiles, botOptions, copyText, guestNote,
  hostRoom, loadMatch, saveMatch, useMatchRoom, useMatchRequest, useMouse, usePageTitle, useSavedGame,
} from './codLobby.jsx';
import { useCouchGamepads } from './useCouchGamepads.js';
import { withMouse } from './mouse.js';
import './halo-lobby.css';
import './cod-lobby.css';

const DEFAULT_META = {
  maps: [{ id: 'mp_dome', label: 'Dome' }, { id: 'mp_seatown', label: 'Seatown' }, { id: 'mp_hardhat', label: 'Hardhat' }],
  modes: [{ id: 'dm', label: 'Free-for-all' }, { id: 'war', label: 'Team Deathmatch' }],
  bot_skills: [{ id: 'easy', label: 'Easy' }, { id: 'normal', label: 'Normal' }, { id: 'hard', label: 'Hard' }],
  max_bots: 10,
  max_players: 8,
};
const DEFAULT_SETTINGS = { mode: 'war', bots: 6, bot_skill: 'normal' };

// One engine, one kind of room and one saved level. Each game has its own page and maps.
const GAMES = {
  mw3: {
    id: 'mw2', title: 'Modern Warfare 3', base: '/arcade/mw3', matchKey: 'arcade.mw3.match', firstMap: 'mp_dome',
    lede: 'Fight over Dome, Seatown and Hardhat in your browser with bots, friends or both.',
  },
  mw2: {
    id: 'mw2-maps', title: 'Modern Warfare 2', base: '/arcade/mw2', matchKey: 'arcade.mw2.match', firstMap: 'mp_rust',
    lede: 'Fight over Rust, Terminal, Highrise and 13 more maps in your browser with bots, friends or both.',
    experimental: 'This version runs on a stand-in engine, so it doesn’t feel like the original game yet.',
  },
};

const gameOf = (map) => (MW3_MAPS.has(map) ? 'mw3' : 'mw2');

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Mouse'],
  ['Fire', 'Left click'],
  ['Aim', 'Right click'],
  ['Jump', 'Space'],
  ['Sprint', 'Shift'],
  ['Hold breath while scoped', 'Shift'],
  ['Reload', 'R'],
  ['Call in a killstreak', '4'],
  ['Choose a weapon', 'B'],
  ['Scoreboard', 'Tab'],
  ['Free the mouse', 'Esc'],
];

export function buildMw3LaunchUrl(session, room, name = '', game = 'mw3') {
  if (!session?.launch_url) throw new Error('Modern Warfare is not available right now. Try again in a minute.');
  const url = new URL(session.launch_url);
  const { map, mode, bots, bot_skill: skill = '' } = room.settings;
  Object.entries({ play: '1', lobby: game === 'mw2' ? 'mw2' : 'mw3', room: room.code, map, gametype: mode, bots: room.is_host ? bots : 0, bot_skill: room.is_host ? skill : '', name })
    .forEach(([key, value]) => { if (value !== '') url.searchParams.set(key, String(value)); });
  const hash = new URLSearchParams(webBundleHash(session));
  hash.set('relay', room.relay.url);
  hash.set('relay_ticket', room.relay.ticket);
  hash.set('role', room.is_host ? 'host' : 'guest');
  url.hash = hash.toString();
  return url.toString();
}

const OUTCOMES = { won: 'Victory', lost: 'Defeat', draw: 'Draw' };

function LastMatch({ match }) {
  const { score, kills, deaths, extras } = match;
  const rows = [
    ['Kills / deaths', kills == null || deaths == null ? null : `${kills} / ${deaths}`],
    ['Score', score?.toLocaleString('en-US')],
    ['Best streak', extras.streak],
    ['XP earned', extras.xp?.toLocaleString('en-US')],
  ].filter(([, value]) => value != null);
  return (
    <section className="halo-card" aria-label="Last match">
      <h2>Last match: {OUTCOMES[match.result] || 'Not finished'}</h2>
      <p>{match.map_label} · {match.mode_label}</p>
      <ul className="cod-list">
        {rows.map(([label, value]) => <li key={label} className="cod-row"><span>{label}</span><strong>{value}</strong></li>)}
      </ul>
      <p><Link to="/arcade/profile">All your matches</Link></p>
    </section>
  );
}

function fitSettings(meta, maps, firstMap, saved) {
  const { map, mode, bots, bot_skill: skill } = { map: firstMap, ...DEFAULT_SETTINGS, ...saved };
  return {
    map: (maps.find((m) => m.id === map) || maps.find((m) => m.id === firstMap) || maps[0])?.id || '',
    mode: meta.modes.some((m) => m.id === mode) ? mode : meta.modes[0].id,
    bots: Math.max(0, Math.min(meta.max_bots, Number(bots) || 0)),
    ...(meta.bot_skills && { bot_skill: meta.bot_skills.some((s) => s.id === skill) ? skill : DEFAULT_SETTINGS.bot_skill }),
  };
}

function Mw3Lobby({ session, game = 'mw3', navigateTo = (url) => window.location.assign(url) }) {
  const { id: gameId, title, base, matchKey, firstMap, lede, experimental } = GAMES[game];
  const { code = '' } = useParams();
  const navigate = useArcadeNavigate();
  const preview = usePreviewDigest();
  const { supabase } = useSupabase();
  const coverOf = useArcadeCovers();
  const account = session?.user.id;
  const request = useMatchRequest(supabase, account);
  const mouse = useMouse(request, account, 'mw2');
  const [saved, updateSaved] = useSavedGame(request, 'web-profiles/mw2', account);
  const [meta, setMeta] = useState(null);
  const [rooms, setRooms] = useState([]);
  const roomPath = account && code ? `mw3/rooms/${encodeURIComponent(code)}` : '';
  const { room, setRoom, roomProblem, error, busy, run, retry, leave } = useMatchRoom(roomPath, request, 2000);
  const [lastMatch, setLastMatch] = useState(null);
  const [draft, setDraft] = useState(() => loadMatch(matchKey));
  const [listError, setListError] = useState('');
  const [toast, setToast] = useState(null);
  const rootRef = useRef(null);
  usePageTitle(title);
  useEffect(() => registerPageAgent(), []);

  const rules = meta || DEFAULT_META;
  const maps = rules.maps.filter((m) => gameOf(m.id) === game || m.id === room?.settings.map);
  const settings = room ? room.settings : fitSettings(rules, maps, firstMap, draft);
  const noMaps = Boolean(meta) && !room && maps.length === 0;
  const canEdit = !room || room.is_host;
  const ownMap = rules.maps.find((m) => m.id === settings.map);
  const progress = progressFor(saved && readProfile(saved.files));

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
          const next = await request('mw3/meta', 'GET', undefined, signal);
          setMeta(next);
          haveMeta = true;
        }
        if (code) clearInterval(id);
        else {
          const list = await request('mw3/rooms', 'GET', undefined, signal);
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
    if (!account) return undefined;
    const controller = new AbortController();
    request('matches?game=mw2', 'GET', undefined, controller.signal)
      .then(({ recent = [] }) => setLastMatch(recent[0] || null)).catch(() => {});
    return () => controller.abort();
  }, [account, request]);

  const wantedMap = session && meta && ownMap && (!code || room) ? settings.map : '';
  useEffect(() => {
    if (!wantedMap) return undefined;
    const id = setTimeout(() => { request('mw3/warm', 'POST', { map: wantedMap }).catch(() => {}); }, MAP_SETTLE_MS);
    return () => clearTimeout(id);
  }, [wantedMap, request]);

  function change(patch) {
    const next = fitSettings(rules, maps, firstMap, { ...settings, ...patch });
    saveMatch(matchKey, next);
    setDraft(next);
    if (!room) return;
    run(async (send) => {
      const updated = await send(roomPath, 'PATCH', patch);
      setRoom((prev) => ({ ...prev, ...updated }));
    });
  }

  const play = () => run(async (send, signal) => {
    const id = room ? room.code : (await hostRoom(send, 'mw3', settings)).code;
    const path = `mw3/rooms/${encodeURIComponent(id)}`;
    const [launch, current] = await Promise.all([send('sessions', 'POST', { game: 'mw2', version: preview || undefined }), send(path)]);
    if (current.is_host) await send(`${path}/start`, 'POST');
    await send(`${path}/launch`, 'POST').catch(() => {});
    signal.throwIfAborted();
    const me = current.members.find((m) => m.user_id === account);
    rememberGame(gameId);
    navigateTo(withMouse(buildMw3LaunchUrl(launch, current, me?.name || '', game), 'mw2'));
  });

  const invite = () => run(async (send, signal) => {
    const id = room ? room.code : (await hostRoom(send, 'mw3', settings)).code;
    const link = `${window.location.origin}${base}/${id}`;
    const copied = await copyText(link);
    if (signal.aborted) return;
    setToast({ id, text: copied ? 'Invite link copied.' : link });
    if (!room) navigate(`${base}/${id}`);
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
    setToast(null);
    navigate(base);
  });

  const chooseWeapon = (id) => run(() => updateSaved((files) => withWeapon(files, id)));

  const { pads, anyConnected: padsConnected, confirmingBack } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: () => { if (!busy && meta && !noMaps && !roomProblem && (!code || room)) play(); },
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? base : '/arcade'); },
  });

  return (
    <main className="halo-lobby-page cod-lobby-page mw3-lobby-page" ref={rootRef}>
      <LobbyBar title={title} />

      <div className="halo-lobby-wrap">
        <header className={`cod-hero ${session ? 'cod-hero-small' : ''}`}>
          <div>
            <p className="cod-hero-game">Call of Duty{experimental && ' · Experimental'}</p>
            <h1>{title}</h1>
            {saved ? (
              <RankBar
                level={progress.level}
                fraction={progress.fraction}
                left={progress.left}
                note={progress.next.length
                  ? `Level ${progress.next[0].level} unlocks ${progress.next.map((item) => item.label).join(' and ')}`
                  : 'Everything is unlocked'}
              />
            ) : (
              <p className="cod-hero-lede">
                {lede} Up to {rules.max_players} players.
              </p>
            )}
            {experimental && <p className="cod-hero-lede cod-hero-note">{experimental}</p>}
          </div>
          <figure className="cod-hero-art"><ModeArt mode={gameId} thumb={coverOf(gameId)} /></figure>
        </header>

        {(error || listError) && <div className="halo-error" role="alert">{error || listError}</div>}
        {confirmingBack && <p className="halo-toast" role="status">Press B again to {room?.is_host ? 'close' : 'leave'} this room.</p>}
        {toast && toast.id === code && !roomProblem && <p className="halo-toast" role="status">{toast.text}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening {title}…</p></section>
        ) : !session ? (
          <SignInGate title={`Sign in to play Call of Duty: ${title}`} />
        ) : roomProblem ? (
          <section className="halo-card">
            <h2>{roomProblem.status === 404 ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.status === 404
                ? 'Rooms close when the host leaves or the server restarts. You can still start your own match.'
                : roomProblem.message}
            </p>
            <div className="halo-lobby-actions">
              <Link to={base} className="halo-btn halo-btn-primary">Start your own match</Link>
              {roomProblem.code === KICKED && <button type="button" className="halo-btn" onClick={rejoin} disabled={busy}>Join again</button>}
            </div>
          </section>
        ) : code && !room ? (
          <section className="halo-card">
            <p role="status">Joining room <code>{code}</code>…</p>
            <Link className="halo-btn" to={base}>Back to lobby</Link>
          </section>
        ) : (
          <Tabs defaultValue="play" className="cod-tabs">
            <TabsList aria-label={title}>
              <TabsTab value="play">Play</TabsTab>
              <TabsTab value="loadout">Loadout</TabsTab>
              <TabsTab value="controls">Controls</TabsTab>
            </TabsList>

            <TabsPanel value="play" className="halo-grid">
              <section className="halo-card halo-card-live" aria-label="Match">
                {noMaps ? (
                  <>
                    <h2>Add your maps first</h2>
                    <p>These maps come from your own copy of Modern Warfare 2. None of them are in your Cozy Fridge yet. Once they are, they show up here.</p>
                  </>
                ) : canEdit ? (
                  <>
                    <Tiles label="Map" value={settings.map} options={game === 'mw2' ? maps.map(({ id, label }) => ({ id, label })) : maps} disabled={busy} onChange={(map) => change({ map })} />
                    <div className="cod-picks">
                      <Pick label="Mode" value={settings.mode} options={rules.modes} disabled={busy} onChange={(mode) => change({ mode })} />
                      <Pick label="Bots" value={settings.bots} options={botOptions(rules.max_bots)} disabled={busy} onChange={(bots) => change({ bots: Number(bots) })} />
                      {rules.bot_skills && <Pick label="Bot difficulty" value={settings.bot_skill} options={rules.bot_skills} disabled={busy || settings.bots === 0} onChange={(skill) => change({ bot_skill: skill })} />}
                    </div>
                  </>
                ) : (
                  <>
                    <h2>{settings.map_label} · {settings.mode_label}</h2>
                    <p>{guestNote(room)}</p>
                  </>
                )}
                {ownMap?.note && <p>This map runs from your own Modern Warfare 2 files. It has no map sounds, smoke or breakable glass yet, and friends need their own copy to join.</p>}
                {room && meta && !ownMap && <p>This Modern Warfare 2 map is not in your Cozy Fridge. You can link your own game folder after pressing Play.</p>}
                {!noMaps && (
                  <>
                    <button type="button" className="halo-btn halo-btn-primary cod-play" onClick={play} disabled={busy || !meta}>
                      {busy ? 'Starting…' : 'Play'}
                    </button>
                    <p>Goes straight into the match. The first load takes a few minutes while your game files stream in; later loads are faster.</p>
                  </>
                )}
              </section>
              <PartyPanel room={room} busy={busy || (!room && (!meta || noMaps))} onInvite={invite} onKick={kick} onLeave={leaveRoom}>
                {padsConnected && <p>Controllers: {pads.map((pad) => `P${pad.slot} · ${pad.name}`).join(', ')}</p>}
                {!room && (
                  <OpenRooms
                    base={base}
                    disabled={busy}
                    rooms={rooms.filter((r) => gameOf(r.settings.map) === game)}
                    describe={(r) => `${r.settings.map_label} · ${r.settings.mode_label}`}
                    onJoinCode={(id) => navigate(`${base}/${encodeURIComponent(id)}`)}
                  />
                )}
              </PartyPanel>
              {lastMatch && <LastMatch match={lastMatch} />}
            </TabsPanel>

            <TabsPanel value="loadout" className="halo-grid">
              <section className="halo-card" aria-label="Weapon">
                <h2>Weapon</h2>
                <Tiles
                  label="Weapon"
                  value={progress.held.id}
                  disabled={busy || !saved}
                  options={WEAPONS.map((w) => ({ ...w, locked: w.level > progress.level, note: w.level > progress.level ? `Level ${w.level}` : 'Unlocked' }))}
                  onChange={chooseWeapon}
                />
                <p>You start each match with this weapon. Press <kbd>B</kbd> in a match to swap it.</p>
              </section>
              <section className="halo-card" aria-label="Killstreaks">
                <h2>Killstreaks</h2>
                <ul className="cod-list">
                  {STREAKS.map((s) => (
                    <li key={s.id} className="cod-row">
                      <span>{s.label} · {s.kills} kills in a row</span>
                      <strong>{s.level > progress.level ? `Level ${s.level}` : 'Unlocked'}</strong>
                    </li>
                  ))}
                </ul>
                <p>A kill is worth 100 XP, an assist 25 and a win 500.</p>
              </section>
            </TabsPanel>

            <TabsPanel value="controls">
              <ControlsPanel mouse={mouse} keys={KEYS}>
                <p>Volume and resolution are in the settings panel beside the game.</p>
              </ControlsPanel>
            </TabsPanel>
          </Tabs>
        )}
        {session && <p className="cod-foot">Everyone plays from their own copy, in Cozy Fridge or a folder on their PC. Cozy Commons does not host any Call of Duty files.</p>}
      </div>
    </main>
  );
}

export default perArcadeAccount(Mw3Lobby);
