import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import './halo-lobby.css';

const DEFAULT_MAPS = [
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
];

const DEFAULT_GAMETYPES = [
  { id: 'slayer', label: 'Slayer' },
  { id: 'team_slayer', label: 'Team Slayer' },
  { id: 'ctf', label: 'Capture the Flag' },
  { id: 'king', label: 'King of the Hill' },
  { id: 'oddball', label: 'Oddball' },
];

const DEFAULT_SKILLS = ['recruit', 'easy', 'normal', 'heroic', 'veteran', 'legendary'];

function useOrbitalChoirMusic() {
  const ctxRef = useRef(null);
  const gainRef = useRef(null);
  const timerRef = useRef(null);
  const [playing, setPlaying] = useState(false);

  const stop = useCallback(() => {
    clearInterval(timerRef.current);
    timerRef.current = null;
    if (gainRef.current && ctxRef.current) {
      const now = ctxRef.current.currentTime;
      gainRef.current.gain.cancelScheduledValues(now);
      gainRef.current.gain.setTargetAtTime(0.0001, now, 0.25);
    }
    setPlaying(false);
  }, []);

  const toggle = useCallback(() => {
    if (playing) {
      stop();
      return;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!ctxRef.current) {
      const ctx = new AudioCtx();
      const master = ctx.createGain();
      master.gain.value = 0.0001;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 720;
      filter.Q.value = 1.2;
      filter.connect(master);
      master.connect(ctx.destination);

      // Dorian modal chant progression (D2-A2-D3-F3-A3 -> C3-G3 -> E3-A3)
      const chords = [
        [146.83, 220.0, 293.66, 349.23],
        [130.81, 196.0, 261.63, 329.63],
        [164.81, 220.0, 293.66, 392.0],
        [146.83, 220.0, 261.63, 329.63],
      ];
      const oscs = chords[0].map((freq, idx) => {
        const osc = ctx.createOscillator();
        osc.type = idx % 2 === 0 ? 'triangle' : 'sine';
        osc.frequency.value = freq;
        osc.detune.value = (idx - 1.5) * 4.5;
        const voiceGain = ctx.createGain();
        voiceGain.gain.value = idx === 0 ? 0.24 : 0.14;
        osc.connect(voiceGain);
        voiceGain.connect(filter);
        osc.start();
        return osc;
      });
      let step = 0;
      timerRef.current = setInterval(() => {
        step = (step + 1) % chords.length;
        const t = ctx.currentTime;
        oscs.forEach((osc, i) => osc.frequency.setTargetAtTime(chords[step][i], t, 1.1));
      }, 4800);
      ctxRef.current = ctx;
      gainRef.current = master;
    }
    if (ctxRef.current.state === 'suspended') {
      ctxRef.current.resume().catch(() => {});
    }
    const now = ctxRef.current.currentTime;
    gainRef.current.gain.cancelScheduledValues(now);
    gainRef.current.gain.setTargetAtTime(0.11, now, 0.6);
    setPlaying(true);
  }, [playing, stop]);

  useEffect(() => () => {
    clearInterval(timerRef.current);
    if (ctxRef.current) ctxRef.current.close().catch(() => {});
  }, []);

  return { playing, toggle };
}

export default function HaloLobby({ navigateTo = (url) => window.location.assign(url) }) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const route = useLocation();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const signInHref = '/account?next=' + encodeURIComponent(route.pathname + route.search);

  const [session, setSession] = useState(undefined);
  const [meta, setMeta] = useState({ maps: DEFAULT_MAPS, gametypes: DEFAULT_GAMETYPES, bot_skills: DEFAULT_SKILLS, server: null });
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [draft, setDraft] = useState({ map: 'bloodgulch', gametype: 'slayer', bots_count: 6, bots_skill: 'normal', bots_teams: 'even' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const launchedSeqRef = useRef(null);
  const sawWaitingRef = useRef(false);
  const music = useOrbitalChoirMusic();

  useEffect(() => {
    let cancelled = false;
    if (!supabase) { setSession(null); return undefined; }
    supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) setSession(data?.session?.user?.is_anonymous ? null : data?.session ?? null);
    }).catch(() => { if (!cancelled) setSession(null); });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_e, value) => {
      if (!cancelled) setSession(value?.user?.is_anonymous ? null : value ?? null);
    });
    return () => { cancelled = true; subscription.unsubscribe(); };
  }, [supabase]);

  const request = useCallback(async (path, method = 'GET', body) => {
    const { data } = await supabase.auth.getSession();
    if (!data?.session?.access_token) throw new Error('Sign in with Cozy Commons to join Halo.');
    const headers = {
      Authorization: 'Bearer ' + data.session.access_token,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    };
    const resp = await fetch(`${api}/arcade/${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Request failed.');
    return payload;
  }, [api, supabase]);

  // Load metadata & room list when on /arcade/halo
  useEffect(() => {
    if (!session) return undefined;
    let cancelled = false;
    const refresh = async () => {
      try {
        const [m, list] = await Promise.all([request('halo/meta'), request('halo/rooms')]);
        if (cancelled) return;
        setMeta(m);
        setRooms(list.rooms || []);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    };
    refresh();
    if (!code) {
      const id = setInterval(refresh, 4000);
      return () => { cancelled = true; clearInterval(id); };
    }
    return () => { cancelled = true; };
  }, [session, code, request]);

  // Poll active waiting room when on /arcade/halo/:code
  useEffect(() => {
    if (!session || !code) {
      setRoom(null);
      sawWaitingRef.current = false;
      launchedSeqRef.current = null;
      return undefined;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const state = await request(`halo/rooms/${encodeURIComponent(code)}`);
        if (cancelled) return;
        setRoom(state);
        setError('');
        if (state.status === 'waiting') {
          sawWaitingRef.current = true;
        } else if (
          state.status === 'in_progress'
          && state.launch_url
          && sawWaitingRef.current
          && launchedSeqRef.current !== state.match_seq
        ) {
          launchedSeqRef.current = state.match_seq;
          setToast('Match starting — dropping straight into Halo…');
          navigateTo(state.launch_url);
        }
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    };
    poll();
    const id = setInterval(poll, 1800);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request, navigateTo]);

  async function createRoom() {
    setBusy(true); setError('');
    try {
      const created = await request('halo/rooms', 'POST', draft);
      navigate(`/arcade/halo/${created.code}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function updateSettings(patch) {
    if (!room) return;
    setError('');
    try {
      const next = await request(`halo/rooms/${encodeURIComponent(room.code)}`, 'PATCH', patch);
      setRoom((prev) => ({ ...prev, ...next }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function toggleReady() {
    if (!room) return;
    const me = room.members.find((m) => m.user_id === session?.user?.id);
    try {
      const next = await request(`halo/rooms/${encodeURIComponent(room.code)}/ready`, 'POST', { ready: !me?.ready });
      setRoom((prev) => ({ ...prev, ...next }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function startMatch() {
    if (!room) return;
    setBusy(true); setError('');
    try {
      const started = await request(`halo/rooms/${encodeURIComponent(room.code)}/start`, 'POST');
      setRoom((prev) => ({ ...prev, ...started }));
      if (started.launch_url) {
        launchedSeqRef.current = started.match_seq;
        setToast('Launching everyone into the match…');
        navigateTo(started.launch_url);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function joinMatchNow() {
    if (!room) return;
    if (room.launch_url && !room.needs_relaunch) {
      navigateTo(room.launch_url);
      return;
    }
    setBusy(true); setError('');
    try {
      const joined = await request(`halo/rooms/${encodeURIComponent(room.code)}/join`, 'POST');
      setRoom((prev) => ({ ...prev, ...joined }));
      if (joined.launch_url) {
        launchedSeqRef.current = joined.match_seq;
        setToast('Server awake — dropping into the match…');
        navigateTo(joined.launch_url);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function returnToWaiting() {
    if (!room) return;
    setBusy(true); setError('');
    try {
      const next = await request(`halo/rooms/${encodeURIComponent(room.code)}/end`, 'POST');
      setRoom((prev) => ({ ...prev, ...next, launch_url: null }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function leaveRoom() {
    if (!room) return;
    try { await request(`halo/rooms/${encodeURIComponent(room.code)}/leave`, 'POST'); } catch { /* ignore */ }
    navigate('/arcade/halo');
  }

  async function launchSoloCampaign() {
    setBusy(true); setError('');
    try {
      const next = await request('sessions', 'POST', { game: 'halo-ce' });
      if (next?.launch_url) {
        const hash = next.profile_token ? `#profile=${encodeURIComponent(next.profile_token)}` : '';
        navigateTo(`${next.launch_url}${hash}`);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function copyInvite() {
    const url = `${window.location.origin}/arcade/halo/${room.code}`;
    try {
      await navigator.clipboard.writeText(url);
      setToast('Copied waiting room invite link — send it to your friends!');
    } catch {
      setToast(url);
    }
  }

  const serverInfo = room?.server || meta.server;
  const serverOnline = Boolean(serverInfo?.online);
  const currentSettings = room?.settings || draft;
  const botsSupported = ['slayer', 'team_slayer', 'ctf', 'oddball', 'king'].includes(currentSettings.gametype);

  return (
    <main className="halo-lobby-page">
      <header className="halo-lobby-bar">
        <div className="halo-lobby-wrap halo-lobby-bar-inner">
          <div className="halo-lobby-brand">
            <Link to="/arcade" className="halo-btn">← All Games</Link>
            <span className="halo-lobby-ring" aria-hidden="true" />
            <span>Cozy Halo Lobby</span>
          </div>
          <div className="halo-lobby-actions">
            <button type="button" className="halo-btn" onClick={music.toggle} aria-pressed={music.playing}>
              {music.playing ? '♫ Lobby Music: On' : '♫ Lobby Music: Off'}
            </button>
            {session && (
              <button type="button" className="halo-btn" onClick={launchSoloCampaign} disabled={busy}>
                Solo Campaign / Launcher →
              </button>
            )}
          </div>
        </div>
      </header>

      <div className="halo-lobby-wrap">
        <section className="halo-hero">
          <span className="halo-eyebrow">Cozy Commons · Xbox Games</span>
          <h1>HALO: COMBAT EVOLVED</h1>
          <div className="halo-pill-row">
            <span className="halo-pill">
              <span className={`halo-dot ${serverOnline ? 'ok' : serverInfo?.standby ? 'ice' : ''}`} />
              {serverOnline
                ? `Dedicated Server Online (${serverInfo.tick_ms_avg ?? 0} ms tick)`
                : serverInfo?.standby
                  ? 'Dedicated Server Ready (auto-wakes in ~4s)'
                  : 'Dedicated Server: Standby'}
            </span>
            <span className="halo-pill">
              <span className="halo-dot ice" />
              Direct-into-Match Launch · Join-in-Progress · Cloud Saves
            </span>
          </div>
        </section>

        {error && <div className="halo-error" role="alert">{error}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening Cozy Halo lobby…</p></section>
        ) : !session ? (
          <section className="halo-card halo-card-live">
            <h2>Sign in to play Halo: Combat Evolved</h2>
            <p>Halo lobbies, dedicated server matches, AI bots, and cloud saves are available to signed-in Cozy Commons members.</p>
            <div>
              <a href={signInHref} className="halo-btn halo-btn-primary">Sign in with Cozy Commons</a>
            </div>
          </section>
        ) : !code ? (
          <div className="halo-grid">
            <section className="halo-card halo-card-live">
              <h2>Create a Waiting Room</h2>
              <p>Pick your map, mode, and AI bots here in Cozy Commons. When you hit Start Match, everyone drops straight into the match — no 2001 Xbox menus.</p>
              <div className="halo-fields">
                <label>Map
                  <select className="halo-select" value={draft.map} onChange={(e) => setDraft({ ...draft, map: e.target.value })}>
                    {meta.maps.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                  </select>
                </label>
                <label>Mode
                  <select className="halo-select" value={draft.gametype} onChange={(e) => setDraft({ ...draft, gametype: e.target.value })}>
                    {meta.gametypes.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
                  </select>
                </label>
                <label>AI Bots
                  <select className="halo-select" value={draft.bots_count} onChange={(e) => setDraft({ ...draft, bots_count: Number(e.target.value) })}>
                    {[0, 3, 6, 8, 10, 12, 16, 20, 24].map((n) => <option key={n} value={n}>{n === 0 ? 'Off (Humans only)' : `${n} Server Bots`}</option>)}
                  </select>
                </label>
                <label>Bot Skill
                  <select className="halo-select" value={draft.bots_skill} disabled={draft.bots_count === 0} onChange={(e) => setDraft({ ...draft, bots_skill: e.target.value })}>
                    {meta.bot_skills.map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}
                  </select>
                </label>
              </div>
              <div className="halo-lobby-actions">
                <button type="button" className="halo-btn halo-btn-primary" onClick={createRoom} disabled={busy}>
                  {busy ? 'Creating…' : 'Open Waiting Room'}
                </button>
              </div>
            </section>

            <section className="halo-card">
              <h2>Active Rooms</h2>
              {rooms.length === 0 ? (
                <p>No active Halo rooms yet. Open a waiting room to invite friends or launch solo with server bots.</p>
              ) : (
                <ul className="halo-roster">
                  {rooms.map((r) => (
                    <li key={r.code}>
                      <div>
                        <strong>{r.settings.map_label} · {r.settings.gametype_label}</strong>
                        <p>{r.member_count} player(s){r.settings.bots_count > 0 ? ` + ${r.settings.bots_count} bots` : ''} · {r.status === 'in_progress' ? 'In Match' : 'Waiting'}</p>
                      </div>
                      <Link to={`/arcade/halo/${r.code}`} className="halo-btn halo-btn-primary">
                        {r.status === 'in_progress' ? 'Join Match' : 'Enter Room'}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : !room ? (
          <section className="halo-card"><p>Joining waiting room <code>{code}</code>…</p></section>
        ) : (
          <div className="halo-grid">
            <section className={`halo-card ${room.status === 'in_progress' ? 'halo-card-live' : ''}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h2>{room.status === 'in_progress' ? 'Match in Progress' : 'Waiting Room'} · <code>{room.code}</code></h2>
                <button type="button" className="halo-btn halo-btn-gold" onClick={copyInvite}>Copy Room Invite Link</button>
              </div>
              <p>
                {room.status === 'in_progress'
                  ? `Playing ${room.settings.map_label} (${room.settings.gametype_label}). Late friends can jump right in.`
                  : 'Configure the match below. Clicking Start Match launches everyone in this waiting room directly into the game together.'}
              </p>

              <div className="halo-fields">
                <label>Map
                  <select className="halo-select" value={room.settings.map} disabled={!room.is_host} onChange={(e) => updateSettings({ map: e.target.value })}>
                    {meta.maps.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                  </select>
                </label>
                <label>Mode
                  <select className="halo-select" value={room.settings.gametype} disabled={!room.is_host} onChange={(e) => updateSettings({ gametype: e.target.value })}>
                    {meta.gametypes.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
                  </select>
                </label>
                <label>AI Bots
                  <select className="halo-select" value={room.settings.bots_count} disabled={!room.is_host || !botsSupported} onChange={(e) => updateSettings({ bots_count: Number(e.target.value) })}>
                    {[0, 3, 6, 8, 10, 12, 16, 20, 24].map((n) => <option key={n} value={n}>{n === 0 ? 'Off' : `${n} Bots`}</option>)}
                  </select>
                </label>
                <label>Bot Skill
                  <select className="halo-select" value={room.settings.bots_skill} disabled={!room.is_host || !botsSupported || room.settings.bots_count === 0} onChange={(e) => updateSettings({ bots_skill: e.target.value })}>
                    {meta.bot_skills.map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}
                  </select>
                </label>
              </div>

              {room.server_busy_room && (
                <p style={{ color: '#ffcf70' }}>
                  Dedicated server is currently hosting room <code>{room.server_busy_room}</code>.{' '}
                  <Link to={`/arcade/halo/${room.server_busy_room}`} style={{ color: '#8ad8ff' }}>Join that room</Link> or wait for it to finish.
                </p>
              )}

              {!botsSupported && (
                <p style={{ color: '#ffcf70' }}>Note: AI bots currently support Slayer &amp; Team Slayer. {room.settings.gametype_label} runs humans-only.</p>
              )}

              <div className="halo-lobby-actions">
                {room.status === 'in_progress' && (room.launch_url || room.needs_relaunch) && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={joinMatchNow} disabled={busy}>
                    {busy ? 'Waking Server…' : `Join Match Now (${room.settings.map_label})`}
                  </button>
                )}
                {room.is_host && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={startMatch} disabled={busy || Boolean(room.server_busy_room)}>
                    {busy ? 'Starting Server…' : room.status === 'in_progress' ? 'Restart / Switch Map' : 'Start Match for Everyone'}
                  </button>
                )}
                {!room.is_host && room.status === 'waiting' && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={toggleReady}>
                    {room.members.find((m) => m.user_id === session.user.id)?.ready ? 'Unready' : 'Ready Up'}
                  </button>
                )}
                {room.is_host && room.status === 'in_progress' && (
                  <button type="button" className="halo-btn" onClick={returnToWaiting} disabled={busy}>Back to Waiting</button>
                )}
                <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom}>Leave Room</button>
              </div>
            </section>

            <section className="halo-card">
              <h2>Squad Roster ({room.member_count} human{room.member_count === 1 ? '' : 's'})</h2>
              <ul className="halo-roster">
                {room.members.map((m) => (
                  <li key={m.user_id}>
                    <span className="halo-roster-name">{m.name}</span>
                    <div className="halo-lobby-actions">
                      {m.is_host && <span className="halo-tag host">Host</span>}
                      <span className={`halo-tag ${m.ready ? 'ready' : ''}`}>{m.ready ? 'Ready' : 'Waiting'}</span>
                    </div>
                  </li>
                ))}
                {botsSupported && room.settings.bots_count > 0 && (
                  <li>
                    <span className="halo-roster-name">+ {room.settings.bots_count} Server AI Bots ({room.settings.bots_skill})</span>
                    <span className="halo-tag ready">Auto-fill</span>
                  </li>
                )}
              </ul>
              <p style={{ marginTop: 12, fontSize: 12, opacity: 0.78, lineHeight: 1.45 }}>
                <strong>Controllers &amp; Split-Screen:</strong> Plug in 1–4 Xbox, PlayStation, or Switch controllers and press any button so the browser detects them. On Halo&apos;s join screen, choose <em>ADD PLAYER</em> (or press <em>Space</em> to separate Keyboard P1 + Controller P2) to bring up to 4 local players into the same online match.
              </p>
            </section>
          </div>
        )}
      </div>
    </main>
  );
}
