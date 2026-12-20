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

function shortGamepadName(id) {
  const cleaned = String(id || 'Controller')
    .replace(/\s*\([^)]*(?:Vendor|STANDARD GAMEPAD)[^)]*\)/gi, '')
    .replace(/STANDARD GAMEPAD/gi, '')
    .replace(/XInput/gi, '')
    .replace(/\s*\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.length > 30 ? `${cleaned.slice(0, 29)}…` : (cleaned || 'Gamepad');
}

function pulsePad(pad, ms = 90) {
  try {
    const actuator = pad?.vibrationActuator;
    if (actuator && typeof actuator.playEffect === 'function') {
      actuator.playEffect('dual-rumble', { startDelay: 0, duration: ms, weakMagnitude: 0.45, strongMagnitude: 0.35 }).catch(() => {});
    }
  } catch { /* unsupported browser */ }
}

function readConnectedPads() {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return [];
  try {
    return Array.from(navigator.getGamepads()).filter((g) => g && g.connected).slice(0, 4);
  } catch {
    return [];
  }
}

function useCouchGamepads({ onStart, onBack }) {
  const [pads, setPads] = useState([]);
  const onStartRef = useRef(onStart);
  const onBackRef = useRef(onBack);
  onStartRef.current = onStart;
  onBackRef.current = onBack;

  const testRumble = useCallback(() => {
    const current = readConnectedPads();
    current.forEach((pad, idx) => {
      setTimeout(() => pulsePad(pad, 130), idx * 90);
    });
    return current.length;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return undefined;
    }
    let rafId = 0;
    let lastSig = '';
    let lastMoveAt = 0;
    const prevButtons = new Map();

    const syncPads = (pulseIndex = -1) => {
      const current = readConnectedPads();
      const sig = current.map((p) => `${p.index}:${p.id}`).join('|');
      if (sig !== lastSig) {
        lastSig = sig;
        setPads(current.map((p, idx) => ({ index: p.index, slot: idx + 1, name: shortGamepadName(p.id) })));
      }
      if (pulseIndex >= 0) {
        const hit = current.find((p) => p.index === pulseIndex);
        if (hit) pulsePad(hit, 95);
      }
      return current;
    };

    const onConnected = (e) => syncPads(e.gamepad ? e.gamepad.index : -1);
    const onDisconnected = () => syncPads(-1);
    window.addEventListener('gamepadconnected', onConnected);
    window.addEventListener('gamepaddisconnected', onDisconnected);

    const poll = () => {
      const current = syncPads(-1);
      const p1 = current[0];
      if (p1) {
        const now = performance.now();
        const pressed = (idx) => Boolean(p1.buttons?.[idx]?.pressed);
        const edge = (idx) => {
          const cur = pressed(idx);
          const was = prevButtons.get(idx) || false;
          prevButtons.set(idx, cur);
          return cur && !was;
        };
        const axX = p1.axes?.[0] || 0;
        const axY = p1.axes?.[1] || 0;
        const dirNext = pressed(13) || pressed(15) || axY > 0.6 || axX > 0.6;
        const dirPrev = pressed(12) || pressed(14) || axY < -0.6 || axX < -0.6;
        if ((dirNext || dirPrev) && now - lastMoveAt > 180) {
          lastMoveAt = now;
          const root = document.querySelector('.halo-lobby-page');
          const list = root
            ? Array.from(root.querySelectorAll('button:not([disabled]), select:not([disabled]), a[href]')).filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            : [];
          if (list.length) {
            const curIdx = list.indexOf(document.activeElement);
            const nextIdx = curIdx < 0 ? 0 : (curIdx + (dirNext ? 1 : -1) + list.length) % list.length;
            list[nextIdx].focus();
            list[nextIdx].scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
          }
        }
        const aPressed = edge(0);
        const bPressed = edge(1);
        const startPressed = edge(9);
        if (aPressed) {
          const active = document.activeElement;
          if (active && active.closest?.('.halo-lobby-page')) {
            if (active.tagName === 'SELECT') {
              active.selectedIndex = (active.selectedIndex + 1) % active.options.length;
              active.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              active.click();
            }
          }
        }
        if (startPressed && onStartRef.current) onStartRef.current();
        if (bPressed && onBackRef.current) onBackRef.current();
      } else {
        prevButtons.clear();
      }
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(poll);
      }
    };

    syncPads(-1);
    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(poll);
    }
    return () => {
      if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
      window.removeEventListener('gamepadconnected', onConnected);
      window.removeEventListener('gamepaddisconnected', onDisconnected);
    };
  }, []);

  return { pads, testRumble };
}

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
  const [localPlayers, setLocalPlayers] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const launchedSeqRef = useRef(null);
  const sawWaitingRef = useRef(false);
  const playOnArrivalRef = useRef(false);
  const handledPlayLinkRef = useRef(null);
  const [quickPlaying, setQuickPlaying] = useState(false);
  const music = useOrbitalChoirMusic();

  const handleGamepadStart = useCallback(() => {
    if (!session || busy) return;
    if (!code) {
      document.querySelector('[data-halo-primary="create"]')?.click();
    } else {
      document.querySelector('[data-halo-primary="room"]')?.click();
    }
  }, [session, busy, code]);

  const handleGamepadBack = useCallback(() => {
    if (code) {
      document.querySelector('[data-halo-back="leave"]')?.click();
    } else {
      navigate('/arcade');
    }
  }, [code, navigate]);

  const { pads, testRumble } = useCouchGamepads({ onStart: handleGamepadStart, onBack: handleGamepadBack });

  useEffect(() => {
    if (pads.length > 1) {
      const target = Math.min(4, pads.length);
      setLocalPlayers((prev) => (target > prev ? target : prev));
    }
  }, [pads.length]);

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

  useEffect(() => {
    if (!room || !session) return;
    const me = room.members.find((m) => m.user_id === session.user.id);
    if (me && (me.local_players ?? 1) !== localPlayers) {
      request(`halo/rooms/${encodeURIComponent(room.code)}/ready`, 'POST', { local_players: localPlayers })
        .then((next) => setRoom((prev) => (prev ? { ...prev, ...next } : prev)))
        .catch(() => {});
    }
  }, [localPlayers, room?.code, session, request]);

  const openLiveMatch = useCallback(async (roomCode) => {
    const path = `halo/rooms/${encodeURIComponent(roomCode)}`;
    const state = await request(path);
    if (state.status !== 'in_progress' || state.needs_relaunch) {
      await request(`${path}/leave`, 'POST');
      return null;
    }
    if (localPlayers > 1) await request(`${path}/ready`, 'POST', { local_players: localPlayers });
    return state.launch_url && localPlayers === 1 ? state : request(`${path}/join`, 'POST');
  }, [request, localPlayers]);

  const startOwnMatch = useCallback(async () => {
    const created = await request('halo/rooms', 'POST', { ...draft, local_players: localPlayers });
    return request(`halo/rooms/${encodeURIComponent(created.code)}/start`, 'POST');
  }, [request, draft, localPlayers]);

  const quickPlay = useCallback(async () => {
    setBusy(true); setQuickPlaying(true); setError('');
    try {
      const { rooms: open = [] } = await request('halo/rooms');
      const live = open.find((r) => r.status === 'in_progress');
      const match = (live && await openLiveMatch(live.code)) || await startOwnMatch();
      launchedSeqRef.current = match.match_seq;
      navigate(`/arcade/halo/${match.code}`, { replace: true });
      navigateTo(match.launch_url);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false); setQuickPlaying(false);
    }
  }, [request, openLiveMatch, startOwnMatch, navigate, navigateTo]);

  useEffect(() => {
    if (!session || !new URLSearchParams(route.search).has('play') || handledPlayLinkRef.current === route.key) return;
    handledPlayLinkRef.current = route.key;
    navigate(route.pathname, { replace: true });
    if (code) playOnArrivalRef.current = true;
    else quickPlay();
  }, [session, code, route.key, route.pathname, route.search, navigate, quickPlay]);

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
          playOnArrivalRef.current = false;
        } else if (state.status === 'in_progress' && playOnArrivalRef.current) {
          playOnArrivalRef.current = false;
          setToast('Dropping you into the match…');
          const match = state.launch_url ? state : await request(`halo/rooms/${encodeURIComponent(code)}/join`, 'POST');
          if (cancelled) return;
          launchedSeqRef.current = match.match_seq;
          navigateTo(match.launch_url);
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
      const created = await request('halo/rooms', 'POST', { ...draft, local_players: localPlayers });
      navigate(`/arcade/halo/${created.code}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function updateLocalPlayers(nextCount) {
    const clamped = Math.max(1, Math.min(4, Number(nextCount) || 1));
    setLocalPlayers(clamped);
    if (room) {
      try {
        const next = await request(`halo/rooms/${encodeURIComponent(room.code)}/ready`, 'POST', { local_players: clamped });
        setRoom((prev) => ({ ...prev, ...next }));
      } catch { /* ignore transient poll race */ }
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
      const next = await request(`halo/rooms/${encodeURIComponent(room.code)}/ready`, 'POST', { ready: !me?.ready, local_players: localPlayers });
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
    const url = `${window.location.origin}/arcade/halo/${room.code}?play=1`;
    try {
      await navigator.clipboard.writeText(url);
      setToast('Copied waiting room invite link — send it to your friends!');
    } catch {
      setToast(url);
    }
  }

  const liveRoom = rooms.find((r) => r.status === 'in_progress');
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
                Local Couch Split-Screen / Campaign →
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

        {session && (
          <section className="halo-couch-bar" aria-label="Couch Controllers">
            <div className="halo-couch-pads">
              {pads.length === 0 ? (
                <span className="halo-pad-chip empty">Couch Play: Plug in 1–4 controllers &amp; press A/Start to wake (D-Pad navigates lobby)</span>
              ) : (
                <>
                  {pads.map((p) => (
                    <span key={p.index} className="halo-pad-chip">P{p.slot} · {p.name}</span>
                  ))}
                  {pads.length < 4 && (
                    <span className="halo-pad-chip empty">+ Press A on P{pads.length + 1} to add</span>
                  )}
                </>
              )}
            </div>
            <div className="halo-couch-controls">
              <label>
                This TV / PC
                <select
                  className="halo-select"
                  value={localPlayers}
                  onChange={(e) => updateLocalPlayers(Number(e.target.value))}
                  aria-label="Local split-screen players on this machine"
                >
                  <option value={1}>1P</option>
                  <option value={2}>2P Split-Screen</option>
                  <option value={3}>3P Split-Screen</option>
                  <option value={4}>4P Split-Screen</option>
                </select>
              </label>
              {pads.length > 0 && (
                <button
                  type="button"
                  className="halo-btn"
                  style={{ padding: '5px 10px', fontSize: 12 }}
                  onClick={() => {
                    const count = testRumble();
                    setToast(`Sent rumble test to ${count} controller(s).`);
                  }}
                >
                  Test Rumble
                </button>
              )}
            </div>
          </section>
        )}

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
        ) : quickPlaying ? (
          <section className="halo-card halo-card-live" role="status">
            <h2>Getting you into a match…</h2>
            <p>This takes a few seconds longer if the server was asleep.</p>
          </section>
        ) : !code ? (
          <div className="halo-grid">
            <section className="halo-card halo-card-live">
              <h2>Play Multiplayer</h2>
              <p>{liveRoom
                ? `A ${liveRoom.settings.map_label} match is running. Play Now joins it; the settings below are for a new waiting room.`
                : 'Play Now starts a match with these settings. To wait for friends first, open a waiting room.'}</p>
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
                <label>Phone Aim Help
                  <select className="halo-select" value={draft.phone_aim_help === false ? 'off' : 'on'} onChange={(e) => setDraft({ ...draft, phone_aim_help: e.target.value === 'on' })}>
                    <option value="on">On</option>
                    <option value="off">Off for everyone</option>
                  </select>
                </label>
              </div>
              <div className="halo-lobby-actions">
                <button type="button" className="halo-btn halo-btn-primary" data-halo-primary="create" onClick={quickPlay} disabled={busy}>
                  Play Now
                </button>
                <button type="button" className="halo-btn" onClick={createRoom} disabled={busy}>
                  Open Waiting Room
                </button>
                <button type="button" className="halo-btn" onClick={launchSoloCampaign} disabled={busy}>
                  Local Couch Split-Screen / Campaign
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
                      <Link to={`/arcade/halo/${r.code}${r.status === 'in_progress' ? '?play=1' : ''}`} className="halo-btn halo-btn-primary">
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
                <label>Phone Aim Help
                  <select className="halo-select" value={room.settings.phone_aim_help === false ? 'off' : 'on'} disabled={!room.is_host} onChange={(e) => updateSettings({ phone_aim_help: e.target.value === 'on' })}>
                    <option value="on">On</option>
                    <option value="off">Off for everyone</option>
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
                <p style={{ color: '#ffcf70' }}>Note: AI bots support Slayer, Team Slayer, CTF, Oddball, and King of the Hill.</p>
              )}

              <div className="halo-lobby-actions">
                {room.status === 'in_progress' && (room.launch_url || room.needs_relaunch) && (
                  <button type="button" className="halo-btn halo-btn-primary" data-halo-primary="room" onClick={joinMatchNow} disabled={busy}>
                    {busy ? 'Waking Server…' : `Join Match Now (${room.settings.map_label})`}
                  </button>
                )}
                {room.is_host && (
                  <button type="button" className="halo-btn halo-btn-primary" data-halo-primary={room.status === 'in_progress' ? undefined : 'room'} onClick={startMatch} disabled={busy || Boolean(room.server_busy_room)}>
                    {busy ? 'Starting Server…' : room.status === 'in_progress' ? 'Restart / Switch Map' : 'Start Match for Everyone'}
                  </button>
                )}
                {!room.is_host && room.status === 'waiting' && (
                  <button type="button" className="halo-btn halo-btn-primary" data-halo-primary="room" onClick={toggleReady}>
                    {room.members.find((m) => m.user_id === session.user.id)?.ready ? 'Unready' : 'Ready Up'}
                  </button>
                )}
                {room.is_host && room.status === 'in_progress' && (
                  <button type="button" className="halo-btn" onClick={returnToWaiting} disabled={busy}>Back to Waiting</button>
                )}
                <button type="button" className="halo-btn halo-btn-danger" data-halo-back="leave" onClick={leaveRoom}>Leave Room</button>
              </div>
            </section>

            <section className="halo-card">
              <h2>Squad Roster ({room.total_human_players ?? room.member_count} human{(room.total_human_players ?? room.member_count) === 1 ? '' : 's'})</h2>
              <ul className="halo-roster">
                {room.members.map((m) => (
                  <li key={m.user_id}>
                    <span className="halo-roster-name">{m.name}</span>
                    <div className="halo-lobby-actions">
                      {m.local_players > 1 && <span className="halo-tag">{m.local_players}P Split</span>}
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
