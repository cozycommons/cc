import React, { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import './halo-lobby.css';

const PROTOCOL = 13;
const BOT_COUNTS = [0, 4, 8, 12, 16, 24, 32];
const DEFAULT_META = {
  protocol: PROTOCOL,
  maps: [{ id: 'tat2', label: 'Tatooine: Mos Eisley', eras: ['cw', 'gcw'] }],
  eras: [{ id: 'cw', label: 'Clone Wars' }, { id: 'gcw', label: 'Galactic Civil War' }],
  modes: [{ id: 'con', label: 'Conquest' }],
  difficulties: ['easy', 'normal', 'hard', 'elite'],
  max_players: 8,
};
const DEFAULT_DRAFT = { map: 'tat2', era: 'gcw', mode: 'con', bots: 16, difficulty: 'normal', cheats: false, awards: true };

function mapsForEra(meta, era) {
  return meta.maps.filter((m) => m.eras.includes(era));
}

function withEra(meta, settings, era) {
  const maps = mapsForEra(meta, era);
  const map = maps.some((m) => m.id === settings.map) ? settings.map : maps[0]?.id;
  return { era, map };
}

function capitalized(word) {
  return word[0].toUpperCase() + word.slice(1);
}

function SettingsFields({ meta, settings, disabled, onChange }) {
  return (
    <div className="halo-fields">
      <label>Era
        <select className="halo-select" value={settings.era} disabled={disabled} onChange={(e) => onChange(withEra(meta, settings, e.target.value))}>
          {meta.eras.map((era) => <option key={era.id} value={era.id}>{era.label}</option>)}
        </select>
      </label>
      <label>Map
        <select className="halo-select" value={settings.map} disabled={disabled} onChange={(e) => onChange({ map: e.target.value })}>
          {mapsForEra(meta, settings.era).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      <label>Mode
        <select className="halo-select" value={settings.mode} disabled={disabled} onChange={(e) => onChange({ mode: e.target.value })}>
          {meta.modes.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      <label>AI Bots
        <select className="halo-select" value={settings.bots} disabled={disabled} onChange={(e) => onChange({ bots: Number(e.target.value) })}>
          {BOT_COUNTS.map((n) => <option key={n} value={n}>{n === 0 ? 'Off' : `${n} bots`}</option>)}
        </select>
      </label>
      <label>Difficulty
        <select className="halo-select" value={settings.difficulty} disabled={disabled} onChange={(e) => onChange({ difficulty: e.target.value })}>
          {meta.difficulties.map((d) => <option key={d} value={d}>{capitalized(d)}</option>)}
        </select>
      </label>
      <label>
        <input type="checkbox" checked={settings.awards} disabled={disabled} onChange={(e) => onChange({ awards: e.target.checked })} /> Awards
      </label>
      <label>
        <input type="checkbox" checked={settings.cheats} disabled={disabled} onChange={(e) => onChange({ cheats: e.target.checked })} /> Cheats
      </label>
    </div>
  );
}

export default function OpenbfLobby({ navigateTo = (url) => window.location.assign(url) }) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const route = useLocation();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const signInHref = '/account?next=' + encodeURIComponent(route.pathname + route.search);

  const [session, setSession] = useState(undefined);
  const [meta, setMeta] = useState(DEFAULT_META);
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [draft, setDraft] = useState(DEFAULT_DRAFT);
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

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
    if (!data?.session?.access_token) throw new Error('Sign in with Cozy Commons to play Battlefront.');
    const resp = await fetch(`${api}/arcade/${path}`, {
      method,
      headers: {
        Authorization: 'Bearer ' + data.session.access_token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Request failed.');
    return payload;
  }, [api, supabase]);

  useEffect(() => {
    if (!session) return undefined;
    let cancelled = false;
    const refresh = async () => {
      try {
        const [m, list] = await Promise.all([request('openbf/meta'), request('openbf/rooms')]);
        if (cancelled) return;
        setMeta(m);
        setRooms(list.rooms || []);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    };
    refresh();
    if (code) return () => { cancelled = true; };
    const id = setInterval(refresh, 4000);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  useEffect(() => {
    if (!session || !code) { setRoom(null); return undefined; }
    let cancelled = false;
    let id = null;
    const poll = async () => {
      try {
        const state = await request(`openbf/rooms/${encodeURIComponent(code)}`);
        if (cancelled) return;
        setRoom(state);
        setError('');
      } catch (err) {
        if (cancelled) return;
        setError(err.message);
        setRoom(null);
        clearInterval(id);
      }
    };
    poll();
    id = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  const roomPath = (suffix = '') => `openbf/rooms/${encodeURIComponent(room.code)}${suffix}`;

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
    const created = await request('openbf/rooms', 'POST', draft);
    navigate(`/arcade/openbf/${created.code}`);
  });

  const updateSettings = (patch) => run(async () => {
    const next = await request(roomPath(), 'PATCH', patch);
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const toggleReady = () => run(async () => {
    const me = room.members.find((m) => m.user_id === session?.user?.id);
    const next = await request(roomPath('/ready'), 'POST', { ready: !me?.ready });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const startMatch = () => run(async () => {
    const next = await request(roomPath('/start'), 'POST');
    setRoom((prev) => ({ ...prev, ...next }));
    setToast('Match started. The host app tells everyone connected to the relay.');
  });

  const kick = (userId, ban) => run(async () => {
    const next = await request(roomPath('/kick'), 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const leaveRoom = () => run(async () => {
    await request(roomPath(room.is_host ? '/close' : '/leave'), 'POST').catch(() => {});
    navigate('/arcade/openbf');
  });

  const playSolo = () => run(async () => {
    const next = await request('sessions', 'POST', { game: 'openbf' });
    if (!next?.launch_url) return;
    const hash = next.profile_token ? `#profile=${encodeURIComponent(next.profile_token)}` : '';
    navigateTo(`${next.launch_url}${hash}`);
  });

  const joinInBrowser = () => run(async () => {
    if (!room?.relay?.url || !room?.relay?.ticket) return;
    const next = await request('sessions', 'POST', { game: 'openbf' });
    if (!next?.launch_url) return;
    const sep = next.launch_url.includes('?') ? '&' : '?';
    const hashParams = new URLSearchParams();
    if (next.profile_token) hashParams.set('profile', next.profile_token);
    hashParams.set('relay', room.relay.url);
    hashParams.set('relay_ticket', room.relay.ticket);
    hashParams.set('role', room.is_host ? 'host' : 'guest');
    navigateTo(`${next.launch_url}${sep}room=${encodeURIComponent(room.code)}#${hashParams.toString()}`);
  });

  async function copyText(text, done) {
    try {
      await navigator.clipboard.writeText(text);
      setToast(done);
    } catch {
      setToast(text);
    }
  }

  function joinByCode(event) {
    event.preventDefault();
    const trimmed = joinCode.trim().toLowerCase();
    if (trimmed) navigate(`/arcade/openbf/${encodeURIComponent(trimmed)}`);
  }

  const userId = session?.user?.id;
  const me = room?.members.find((m) => m.user_id === userId);

  return (
    <main className="halo-lobby-page">
      <header className="halo-lobby-bar">
        <div className="halo-lobby-wrap halo-lobby-bar-inner">
          <div className="halo-lobby-brand">
            <Link to="/arcade" className="halo-btn">← All Games</Link>
            <span>Cozy Battlefront Lobby</span>
          </div>
          {session && (
            <div className="halo-lobby-actions">
              <button type="button" className="halo-btn" onClick={playSolo} disabled={busy}>Play Solo / Manage Maps →</button>
            </div>
          )}
        </div>
      </header>

      <div className="halo-lobby-wrap">
        <section className="halo-hero">
          <span className="halo-eyebrow">Cozy Commons · Xbox Games · WebGPU</span>
          <h1>STAR WARS: BATTLEFRONT (openbf)</h1>
          <div className="halo-pill-row">
            <span className="halo-pill"><span className="halo-dot ice" />One player hosts from the desktop app</span>
            <span className="halo-pill"><span className="halo-dot ok" />Up to {meta.max_players} players · Protocol {meta.protocol}</span>
          </div>
        </section>

        {error && <div className="halo-error" role="alert">{error}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening Battlefront lobby…</p></section>
        ) : !session ? (
          <section className="halo-card halo-card-live">
            <h2>Sign in to play Star Wars: Battlefront</h2>
            <p>Battlefront rooms, the relay and cloud profiles are for signed-in Cozy Commons members.</p>
            <div><a href={signInHref} className="halo-btn halo-btn-primary">Sign in with Cozy Commons</a></div>
          </section>
        ) : !code ? (
          <div className="halo-grid">
            <section className="halo-card halo-card-live">
              <h2>Host a Room</h2>
              <p>Pick the battle here, then start the match from the desktop app. Campaign and XL stay single-player.</p>
              <SettingsFields meta={meta} settings={draft} disabled={busy} onChange={(patch) => setDraft({ ...draft, ...patch })} />
              <div className="halo-lobby-actions">
                <button type="button" className="halo-btn halo-btn-primary" onClick={createRoom} disabled={busy}>
                  {busy ? 'Creating…' : 'Open Room'}
                </button>
              </div>
              <form className="halo-lobby-actions" onSubmit={joinByCode}>
                <input className="halo-select" aria-label="Room code" placeholder="Room code" value={joinCode} onChange={(e) => setJoinCode(e.target.value)} />
                <button type="submit" className="halo-btn">Join by Code</button>
              </form>
            </section>

            <section className="halo-card">
              <h2>Active Rooms</h2>
              {rooms.length === 0 ? (
                <p>No Battlefront rooms yet. Open one and share the invite link.</p>
              ) : (
                <ul className="halo-roster">
                  {rooms.map((r) => (
                    <li key={r.code}>
                      <div>
                        <strong>{r.settings.map_label} · {r.settings.era_label} · {r.settings.mode_label}</strong>
                        <p>{r.member_count}/{r.max_players} players · {r.status === 'in_progress' ? 'In Match' : 'Waiting'}{r.compatible ? '' : ' · Different build'}</p>
                      </div>
                      <Link to={`/arcade/openbf/${r.code}`} className="halo-btn halo-btn-primary">Enter Room</Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : !room ? (
          <section className="halo-card">
            <p>Joining room <code>{code}</code>…</p>
            <Link to="/arcade/openbf" className="halo-btn">Back to rooms</Link>
          </section>
        ) : (
          <div className="halo-grid">
            <section className={`halo-card ${room.status === 'in_progress' ? 'halo-card-live' : ''}`}>
              <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                <h2>{room.status === 'in_progress' ? 'Match in Progress' : 'Waiting Room'} · <code>{room.code}</code></h2>
                <button type="button" className="halo-btn halo-btn-gold" onClick={() => copyText(`${window.location.origin}/arcade/openbf/${room.code}`, 'Invite link copied.')}>
                  Copy Invite Link
                </button>
              </div>
              <p>
                Host build: <code>{room.settings.build_id || 'not reported yet'}</code> · protocol {room.settings.protocol}{' '}
                {room.compatible
                  ? <span className="halo-tag ready">Compatible</span>
                  : <span className="halo-tag">Needs protocol {meta.protocol}</span>}
              </p>
              <SettingsFields meta={meta} settings={room.settings} disabled={!room.is_host || busy} onChange={updateSettings} />
              <div className="halo-lobby-actions">
                {room.is_host && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={startMatch} disabled={busy}>
                    {room.status === 'in_progress' ? 'Restart Match' : 'Start Match'}
                  </button>
                )}
                {!room.is_host && room.status === 'waiting' && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={toggleReady} disabled={busy}>
                    {me?.ready ? 'Unready' : 'Ready Up'}
                  </button>
                )}
                {!room.is_host && room.relay?.url && room.relay?.ticket && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={joinInBrowser} disabled={busy}>
                    Join in Browser →
                  </button>
                )}
                {room.relay && (
                  <button type="button" className="halo-btn" onClick={() => copyText(JSON.stringify(room.relay), 'Relay ticket copied for the desktop app.')}>
                    Copy Relay Ticket
                  </button>
                )}
                <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                  {room.is_host ? 'Close Room' : 'Leave Room'}
                </button>
              </div>
            </section>

            <section className="halo-card">
              <h2>Roster ({room.member_count}/{room.max_players})</h2>
              <ul className="halo-roster">
                {room.members.map((m) => (
                  <li key={m.user_id}>
                    <span className="halo-roster-name">{m.name}</span>
                    <div className="halo-lobby-actions">
                      {m.is_host && <span className="halo-tag host">Host</span>}
                      <span className={`halo-tag ${m.connected ? 'ready' : ''}`}>{m.connected ? 'In game' : 'Lobby'}</span>
                      {!m.is_host && <span className={`halo-tag ${m.ready ? 'ready' : ''}`}>{m.ready ? 'Ready' : 'Waiting'}</span>}
                      {room.is_host && !m.is_host && (
                        <>
                          <button type="button" className="halo-btn" onClick={() => kick(m.user_id, false)} disabled={busy}>Kick</button>
                          <button type="button" className="halo-btn halo-btn-danger" onClick={() => kick(m.user_id, true)} disabled={busy}>Ban</button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
                {room.settings.bots > 0 && (
                  <li>
                    <span className="halo-roster-name">+ {room.settings.bots} AI bots ({room.settings.difficulty})</span>
                    <span className="halo-tag ready">Host-run</span>
                  </li>
                )}
              </ul>
            </section>
          </div>
        )}
      </div>
    </main>
  );
}
