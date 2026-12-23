import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { useArcadeSession } from './useArcadeSession.js';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import ModeArt from './ModeArt.jsx';
import { useArcadeCovers } from './guestCatalog';
import { webBundleHash } from './playerOrigin.js';
import { getUrl } from '../api';
import './halo-lobby.css';
import './cod-lobby.css';

const DEFAULT_META = {
  maps: [{ id: 'mp_dome', label: 'Dome' }, { id: 'mp_seatown', label: 'Seatown' }, { id: 'mp_hardhat', label: 'Hardhat' }],
  modes: [{ id: 'dm', label: 'Free-for-all' }, { id: 'war', label: 'Team Deathmatch' }],
  max_bots: 10,
  max_players: 8,
};
const DEFAULT_SETTINGS = { map: 'mp_dome', mode: 'war', bots: 6 };
const ROOM_LOST = new Set([403, 404, 409]);
const MAP_SETTLE_MS = 1000;

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Mouse'],
  ['Fire', 'Left click'],
  ['Jump', 'Space'],
  ['Sprint', 'Shift'],
  ['Reload', 'R'],
  ['Call in a killstreak', '4'],
  ['Choose a weapon', 'B'],
  ['Scoreboard', 'Tab'],
  ['Free the mouse', 'Esc'],
];

export function buildMw3LaunchUrl(session, room, name = '') {
  const url = new URL(session.launch_url);
  const { map, mode, bots } = room.settings;
  Object.entries({ play: '1', room: room.code, map, gametype: mode, bots: room.is_host ? bots : 0, name })
    .forEach(([key, value]) => { if (value !== '') url.searchParams.set(key, String(value)); });
  const hash = new URLSearchParams(webBundleHash(session));
  hash.set('relay', room.relay.url);
  hash.set('relay_ticket', room.relay.ticket);
  hash.set('role', room.is_host ? 'host' : 'guest');
  url.hash = hash.toString();
  return url.toString();
}

function SettingsFields({ meta, settings, disabled, onChange }) {
  return (
    <div className="halo-fields">
      <label>Map
        <select className="halo-select" value={settings.map} disabled={disabled} onChange={(e) => onChange({ map: e.target.value })}>
          {meta.maps.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      <label>Mode
        <select className="halo-select" value={settings.mode} disabled={disabled} onChange={(e) => onChange({ mode: e.target.value })}>
          {meta.modes.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      <label>Bots
        <select className="halo-select" value={settings.bots} disabled={disabled} onChange={(e) => onChange({ bots: Number(e.target.value) })}>
          <option value={0}>No bots</option>
          {Array.from({ length: meta.max_bots }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>{n} {n === 1 ? 'bot' : 'bots'}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

function HowToPlay() {
  return (
    <section className="halo-card" aria-label="How to play">
      <h2>How to play</h2>
      <ol className="cod-steps">
        <li>The host presses <strong>Play</strong> first. Friends open the invite link and press <strong>Play</strong> too.</li>
        <li>The first load takes a few minutes while your game files stream in. Your browser keeps them, so later loads are faster.</li>
        <li>Click the game to take control. Late friends drop into the match that is running.</li>
        <li>3, 5 and 7 kills in a row earn a UAV, a missile strike and a sentry gun.</li>
        <li>XP unlocks new weapons as you level up.</li>
      </ol>
      <dl className="cod-keys">
        {KEYS.map(([action, key]) => <div key={action}><dt>{action}</dt><dd><kbd>{key}</kbd></dd></div>)}
      </dl>
      <p>Everyone plays from their own copy, in Cozy Fridge or a folder on their PC. Cozy Commons does not host any Call of Duty files.</p>
    </section>
  );
}

export default function Mw3Lobby({ navigateTo = (url) => window.location.assign(url) }) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const session = useArcadeSession(supabase);
  const coverOf = useArcadeCovers();
  const [meta, setMeta] = useState(DEFAULT_META);
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [draft, setDraft] = useState(DEFAULT_SETTINGS);
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const request = useCallback(async (path, method = 'GET', body) => {
    const { data } = await supabase.auth.getSession();
    if (!data?.session?.access_token) throw new Error('Sign in with Cozy Commons to play Modern Warfare 3.');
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
        const [m, list] = await Promise.all([request('mw3/meta'), request('mw3/rooms')]);
        if (cancelled) return;
        setMeta(m);
        setRooms(list.rooms || []);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    };
    refresh();
    const id = code ? null : setInterval(refresh, 4000);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  useEffect(() => {
    setRoom(null);
    setRoomProblem(null);
    if (!session || !code) return undefined;
    let cancelled = false;
    let id = null;
    const poll = async () => {
      try {
        const next = await request(`mw3/rooms/${encodeURIComponent(code)}`);
        if (cancelled) return;
        setRoom(next);
        setError('');
      } catch (err) {
        if (cancelled) return;
        if (ROOM_LOST.has(err.status)) {
          clearInterval(id);
          setRoom(null);
          setRoomProblem(err);
        } else {
          setError(err.message);
        }
      }
    };
    id = setInterval(poll, 2000);
    poll();
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  const roomMap = room?.settings.map;
  useEffect(() => {
    if (!roomMap) return undefined;
    const id = setTimeout(() => { request('mw3/warm', 'POST', { map: roomMap }).catch(() => {}); }, MAP_SETTLE_MS);
    return () => clearTimeout(id);
  }, [roomMap, request]);

  const roomPath = (suffix = '') => `mw3/rooms/${encodeURIComponent(room.code)}${suffix}`;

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

  const createRoom = () => run(async () => {
    const created = await request('mw3/rooms', 'POST', draft);
    navigate(`/arcade/mw3/${created.code}`);
  });

  const updateSettings = (patch) => run(async () => {
    const next = await request(roomPath(), 'PATCH', patch);
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const play = () => run(async () => {
    const [launch, current] = await Promise.all([request('sessions', 'POST', { game: 'mw2' }), request(roomPath())]);
    if (current.is_host) await request(roomPath('/start'), 'POST');
    await request(roomPath('/launch'), 'POST').catch(() => {});
    const me = current.members.find((m) => m.user_id === session.user.id);
    navigateTo(buildMw3LaunchUrl(launch, current, me?.name || ''));
  });

  const kick = (userId, ban) => run(async () => {
    const next = await request(roomPath('/kick'), 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const leaveRoom = () => run(async () => {
    await request(roomPath(room.is_host ? '/close' : '/leave'), 'POST').catch(() => {});
    navigate('/arcade/mw3');
  });

  async function copyInvite() {
    const link = `${window.location.origin}/arcade/mw3/${room.code}`;
    try {
      await navigator.clipboard.writeText(link);
      setToast('Invite link copied.');
    } catch {
      setToast(link);
    }
  }

  function joinByCode(event) {
    event.preventDefault();
    const trimmed = joinCode.trim().toLowerCase();
    if (trimmed) navigate(`/arcade/mw3/${encodeURIComponent(trimmed)}`);
  }

  const host = room?.members.find((m) => m.is_host);

  return (
    <main className="halo-lobby-page cod-lobby-page mw3-lobby-page">
      <LobbyBar title="Modern Warfare 3">
        {code && <Link to="/arcade/mw3" className="halo-btn">All rooms</Link>}
      </LobbyBar>

      <div className="halo-lobby-wrap">
        <header className="cod-hero">
          <div>
            <p className="cod-hero-game">Call of Duty</p>
            <h1>Modern Warfare 3</h1>
            <p className="cod-hero-lede">
              Fight over Dome, Seatown and Hardhat in your browser with bots, friends or both. Up to {meta.max_players} players.
            </p>
          </div>
          <figure className="cod-hero-art"><ModeArt mode="mw2" thumb={coverOf('mw2')} /></figure>
        </header>

        {error && <div className="halo-error" role="alert">{error}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening the Modern Warfare 3 lobby…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Call of Duty: Modern Warfare 3" />
        ) : !code ? (
          <div className="cod-lobby-stack">
            <div className="halo-grid">
              <section className="halo-card halo-card-live">
                <h2>Open a room</h2>
                <p>Play the bots alone, or send friends the link.</p>
                <SettingsFields meta={meta} settings={draft} disabled={busy} onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))} />
                <div className="halo-lobby-actions">
                  <button type="button" className="halo-btn halo-btn-primary" onClick={createRoom} disabled={busy}>
                    {busy ? 'Opening…' : 'Open room'}
                  </button>
                </div>
                <form className="halo-lobby-actions" onSubmit={joinByCode}>
                  <input className="halo-select" aria-label="Room code" placeholder="Room code" value={joinCode} onChange={(e) => setJoinCode(e.target.value)} />
                  <button type="submit" className="halo-btn">Join by code</button>
                </form>
              </section>

              <section className="halo-card">
                <h2>Open rooms</h2>
                {rooms.length === 0 ? <p>No rooms are open yet.</p> : (
                  <ul className="halo-roster">
                    {rooms.map((r) => (
                      <li key={r.code}>
                        <div>
                          <strong>{r.settings.map_label} · {r.settings.mode_label}</strong>
                          <p>{r.member_count}/{r.max_players} players · {r.status === 'in_progress' ? 'In match' : 'Waiting'}</p>
                        </div>
                        <Link to={`/arcade/mw3/${r.code}`} className="halo-btn halo-btn-primary">Enter room</Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
            <HowToPlay />
          </div>
        ) : roomProblem ? (
          <section className="halo-card">
            <h2>{roomProblem.status === 404 ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.status === 404
                ? 'Rooms close when the host leaves or the server restarts. Open a new one to keep playing.'
                : roomProblem.message}
            </p>
            <Link to="/arcade/mw3" className="halo-btn halo-btn-primary">See open rooms</Link>
          </section>
        ) : !room ? (
          <section className="halo-card"><p>Joining room <code>{code}</code>…</p></section>
        ) : (
          <div className="cod-lobby-stack">
            <div className="halo-grid">
              <section className="halo-card halo-card-live">
                <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                  <h2>{room.status === 'in_progress' ? 'In match' : 'Room'} · <code>{room.code}</code></h2>
                  <button type="button" className="halo-btn halo-btn-gold" onClick={copyInvite}>Copy invite link</button>
                </div>
                <SettingsFields meta={meta} settings={room.settings} disabled={!room.is_host || busy} onChange={updateSettings} />
                {!room.is_host && (
                  <p>{host?.connected ? `${host.name} is in the game. You can join now.` : `Waiting for ${host?.name || 'the host'} to press Play. You can start loading now.`}</p>
                )}
                <div className="halo-lobby-actions">
                  <button type="button" className="halo-btn halo-btn-primary" onClick={play} disabled={busy}>
                    {busy ? 'Starting…' : 'Play'}
                  </button>
                  <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                    {room.is_host ? 'Close room' : 'Leave room'}
                  </button>
                </div>
              </section>

              <section className="halo-card">
                <h2>Players ({room.member_count}/{room.max_players})</h2>
                <ul className="halo-roster">
                  {room.members.map((m) => (
                    <li key={m.user_id}>
                      <span className="halo-roster-name">{m.name}</span>
                      <div className="halo-lobby-actions">
                        {m.is_host && <span className="halo-tag host">Host</span>}
                        <span className={`halo-tag ${m.connected ? 'ready' : ''}`}>{m.connected ? 'In game' : 'Lobby'}</span>
                        {room.is_host && !m.is_host && (
                          <>
                            <button type="button" className="halo-btn" onClick={() => kick(m.user_id, false)} disabled={busy}>Kick</button>
                            <button type="button" className="halo-btn halo-btn-danger" onClick={() => kick(m.user_id, true)} disabled={busy}>Ban</button>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                  {room.settings.bots > 0 && <li><span className="halo-roster-name">+ {room.settings.bots} {room.settings.bots === 1 ? 'bot' : 'bots'}</span></li>}
                </ul>
              </section>
            </div>
            <HowToPlay />
          </div>
        )}
      </div>
    </main>
  );
}
