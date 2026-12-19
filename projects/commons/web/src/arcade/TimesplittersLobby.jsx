import React, { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import './halo-lobby.css';

const SPLIT2_RELEASE_URL = 'https://github.com/phobos665/split2-recomp/releases/tag/v0.5.2';
const DEFAULT_GAME = {
  id: 'timesplitters2',
  title: 'TimeSplitters 2',
  title_id: '4553000A',
  default_release: 'v0.5.2',
  upstream_release_url: SPLIT2_RELEASE_URL,
  regions: [
    { id: 'usa', label: 'USA (NTSC-U)' },
    { id: 'pal', label: 'PAL (Europe)' },
  ],
  max_consoles: 16,
  default_max_players: 8,
  fridge_label: 'timesplitters2',
};

const DEFAULT_DRAFT = {
  game: 'timesplitters2',
  region: 'usa',
  release: 'v0.5.2',
  note: '',
  max_players: 8,
  is_private: false,
};

const CONSOLE_COUNTS = [2, 4, 6, 8, 12, 16];

function buildCozyLinkCommand(relay, os) {
  if (!relay?.url || !relay?.ticket) return '';
  const bin = os === 'mac' ? './cozy-link' : 'cozy-link.exe';
  return `${bin} --relay "${relay.url}" --ticket "${relay.ticket}"`;
}

function RoomSettingsFields({ gameMeta, settings, disabled, onChange }) {
  return (
    <div className="halo-fields">
      <label>Disc Region
        <select
          className="halo-select"
          value={settings.region}
          disabled={disabled}
          onChange={(e) => onChange({ region: e.target.value })}
        >
          {gameMeta.regions.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
        </select>
      </label>
      <label>Max Consoles
        <select
          className="halo-select"
          value={settings.max_players}
          disabled={disabled}
          onChange={(e) => onChange({ max_players: Number(e.target.value) })}
        >
          {CONSOLE_COUNTS.filter((n) => n <= gameMeta.max_consoles).map((n) => (
            <option key={n} value={n}>{n} consoles</option>
          ))}
        </select>
      </label>
      <label>split2 Release
        <input
          className="halo-select"
          value={settings.release}
          maxLength={32}
          disabled={disabled}
          onChange={(e) => onChange({ release: e.target.value })}
          placeholder="v0.5.2"
        />
      </label>
      <label>Room Note (optional)
        <input
          className="halo-select"
          value={settings.note || ''}
          maxLength={80}
          disabled={disabled}
          onChange={(e) => onChange({ note: e.target.value })}
          placeholder="e.g. Virus + bots · 4P split-screen welcome"
        />
      </label>
      <label style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexDirection: 'row', gridColumn: '1 / -1' }}>
        <input
          type="checkbox"
          checked={Boolean(settings.is_private)}
          disabled={disabled}
          onChange={(e) => onChange({ is_private: e.target.checked })}
        />
        <span>Private / Unlisted (invite link or code only)</span>
      </label>
    </div>
  );
}

function SetupGuideCard({ gameMeta }) {
  return (
    <section className="halo-card">
      <h2>First-Time Setup (Windows &amp; Apple Silicon Mac)</h2>
      <p>
        TimeSplitters 2 runs natively via stock <code>split2-recomp</code> (<strong>{gameMeta.default_release}</strong>) — no Xcode, Homebrew, or Visual Studio needed, and zero port forwarding through Cozy Link.
      </p>
      <ol style={{ margin: '0.6rem 0 0.8rem 1.25rem', lineHeight: 1.55 }}>
        <li>
          <strong>Bring your own Xbox disc dump</strong> (USA or PAL <code>.iso</code> / <code>.xiso</code> / folder).
          Already backed up in <Link to="/account#fridge">Cozy Fridge</Link>? Run <code>fridge thaw</code> to pull your own personal copy onto this machine.
        </li>
        <li>
          <strong>One-time local build (~1–2 min):</strong> Download{' '}
          <a href={gameMeta.upstream_release_url} target="_blank" rel="noreferrer">
            stock split2 {gameMeta.default_release}
          </a>
          , point it at your Xbox dump, and wait for the TS2 main menu.
        </li>
        <li>
          <strong>Join friends with Cozy Link:</strong> Start Cozy Link with the room command below, then open TS2 → <strong>Arcade → System Link</strong> to host or join.
        </li>
      </ol>
      <p style={{ fontSize: '0.88rem', opacity: 0.82 }}>
        Cozy Commons never hosts or stores game files. Everyone in a room should use the same disc region (USA or PAL).
      </p>
    </section>
  );
}

export default function TimesplittersLobby() {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const route = useLocation();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const signInHref = '/account?next=' + encodeURIComponent(route.pathname + route.search);

  const [session, setSession] = useState(undefined);
  const [gameMeta, setGameMeta] = useState(DEFAULT_GAME);
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [draft, setDraft] = useState(DEFAULT_DRAFT);
  const [joinCode, setJoinCode] = useState('');
  const [platformTab, setPlatformTab] = useState(() => (
    typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent) ? 'mac' : 'win'
  ));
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
    if (!data?.session?.access_token) throw new Error('Sign in with Cozy Commons to open TimeSplitters 2 rooms.');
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
        const [metaPayload, listPayload] = await Promise.all([
          request('syslink/meta'),
          request('syslink/rooms?game=timesplitters2'),
        ]);
        if (cancelled) return;
        const ts2 = (metaPayload.games || []).find((g) => g.id === 'timesplitters2');
        if (ts2) setGameMeta(ts2);
        setRooms(listPayload.rooms || []);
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
        const state = await request(`syslink/rooms/${encodeURIComponent(code)}`);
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
    id = setInterval(poll, 2500);
    return () => { cancelled = true; clearInterval(id); };
  }, [session, code, request]);

  const roomPath = (suffix = '') => `syslink/rooms/${encodeURIComponent(room.code)}${suffix}`;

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
    const created = await request('syslink/rooms', 'POST', draft);
    navigate(`/arcade/ts2/${created.code}`);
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

  const kick = (userId, ban) => run(async () => {
    const next = await request(roomPath('/kick'), 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const leaveRoom = () => run(async () => {
    await request(roomPath(room.is_host ? '/close' : '/leave'), 'POST').catch(() => {});
    navigate('/arcade/ts2');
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
    if (trimmed) navigate(`/arcade/ts2/${encodeURIComponent(trimmed)}`);
  }

  const userId = session?.user?.id;
  const me = room?.members.find((m) => m.user_id === userId);
  const cliCommand = buildCozyLinkCommand(room?.relay, platformTab);

  return (
    <main className="halo-lobby-page">
      <header className="halo-lobby-bar">
        <div className="halo-lobby-wrap halo-lobby-bar-inner">
          <div className="halo-lobby-brand">
            <Link to="/arcade" className="halo-btn">← All Games</Link>
            <span>Cozy TimeSplitters 2 · System Link</span>
          </div>
          <div className="halo-lobby-actions">
            <a href={gameMeta.upstream_release_url} target="_blank" rel="noreferrer" className="halo-btn">
              Download split2 {gameMeta.default_release} ↗
            </a>
          </div>
        </div>
      </header>

      <div className="halo-lobby-wrap">
        <section className="halo-hero">
          <span className="halo-eyebrow">Cozy Commons · Native Xbox · System Link Relay</span>
          <h1>TIMESPLITTERS 2</h1>
          <div className="halo-pill-row">
            <span className="halo-pill"><span className="halo-dot ok" />Zero port forwarding via Cozy Link</span>
            <span className="halo-pill"><span className="halo-dot ice" />Windows &amp; Apple Silicon Mac · 4P Split-Screen + Bots</span>
          </div>
        </section>

        {error && <div className="halo-error" role="alert">{error}</div>}
        {toast && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card"><p>Opening TimeSplitters 2 lobby…</p></section>
        ) : !session ? (
          <section className="halo-card halo-card-live">
            <h2>Sign in to play TimeSplitters 2 online</h2>
            <p>System Link rooms, relay tickets, and Cozy Fridge personal disc sync are for signed-in Cozy Commons members.</p>
            <div><a href={signInHref} className="halo-btn halo-btn-primary">Sign in with Cozy Commons</a></div>
          </section>
        ) : !code ? (
          <div className="halo-grid">
            <section className="halo-card halo-card-live">
              <h2>Open a System Link Room</h2>
              <p>Pick your Xbox disc region, open a room, and share the invite link. Anyone in the room can host the match inside TS2.</p>
              <RoomSettingsFields
                gameMeta={gameMeta}
                settings={draft}
                disabled={busy}
                onChange={(patch) => setDraft({ ...draft, ...patch })}
              />
              <div className="halo-lobby-actions">
                <button type="button" className="halo-btn halo-btn-primary" onClick={createRoom} disabled={busy}>
                  {busy ? 'Opening…' : 'Open Room'}
                </button>
              </div>
              <form className="halo-lobby-actions" onSubmit={joinByCode}>
                <input
                  className="halo-select"
                  aria-label="Room code"
                  placeholder="Room code (e.g. ts2-a1b2c3)"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                />
                <button type="submit" className="halo-btn">Join by Code</button>
              </form>
            </section>

            <section className="halo-card">
              <h2>Active Rooms</h2>
              {rooms.length === 0 ? (
                <p>No TimeSplitters 2 rooms open yet. Start one and share the link with friends.</p>
              ) : (
                <ul className="halo-roster">
                  {rooms.map((r) => (
                    <li key={r.code}>
                      <div>
                        <strong>
                          {r.settings.region_label} · {r.settings.release}
                          {r.settings.is_private && <span className="halo-tag" style={{ marginLeft: '0.45rem' }}>Private</span>}
                        </strong>
                        <p>
                          {r.member_count}/{r.max_players} consoles · {r.connected_count} linked
                          {r.settings.note ? ` · ${r.settings.note}` : ''}
                        </p>
                      </div>
                      <Link to={`/arcade/ts2/${r.code}`} className="halo-btn halo-btn-primary">Enter Room</Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <SetupGuideCard gameMeta={gameMeta} />
          </div>
        ) : !room ? (
          <section className="halo-card">
            <p>Joining room <code>{code}</code>…</p>
            <Link to="/arcade/ts2" className="halo-btn">Back to rooms</Link>
          </section>
        ) : (
          <div className="halo-grid">
            <section className={`halo-card ${room.status === 'live' ? 'halo-card-live' : ''}`}>
              <div className="halo-lobby-actions" style={{ justifyContent: 'space-between' }}>
                <h2>{room.status === 'live' ? 'System Link Active' : 'Waiting Room'} · <code>{room.code}</code></h2>
                <button
                  type="button"
                  className="halo-btn halo-btn-gold"
                  onClick={() => copyText(`${window.location.origin}/arcade/ts2/${room.code}`, 'Invite link copied.')}
                >
                  Copy Invite Link
                </button>
              </div>
              <p>
                Region: <strong>{room.settings.region_label}</strong> · split2 <code>{room.settings.release}</code>
                {room.settings.is_private ? ' · Private (unlisted)' : ''}
                {room.settings.note ? ` · ${room.settings.note}` : ''}
              </p>

              <RoomSettingsFields
                gameMeta={gameMeta}
                settings={room.settings}
                disabled={!room.is_host || busy}
                onChange={updateSettings}
              />

              {room.relay && (
                <div style={{ marginTop: '0.9rem', padding: '0.85rem', borderRadius: '8px', background: 'rgba(255,255,255,0.04)' }}>
                  <div className="halo-lobby-actions" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                    <strong>Connect with Cozy Link</strong>
                    <div className="halo-lobby-actions">
                      <button
                        type="button"
                        className={`halo-btn ${platformTab === 'win' ? 'halo-btn-primary' : ''}`}
                        onClick={() => setPlatformTab('win')}
                      >
                        Windows
                      </button>
                      <button
                        type="button"
                        className={`halo-btn ${platformTab === 'mac' ? 'halo-btn-primary' : ''}`}
                        onClick={() => setPlatformTab('mac')}
                      >
                        Mac (Apple Silicon)
                      </button>
                    </div>
                  </div>
                  <pre style={{ overflowX: 'auto', fontSize: '0.82rem', margin: '0 0 0.65rem 0', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    {cliCommand}
                  </pre>
                  <div className="halo-lobby-actions">
                    <button
                      type="button"
                      className="halo-btn halo-btn-primary"
                      onClick={() => copyText(cliCommand, 'Cozy Link command copied. Run it, then open TS2 → Arcade → System Link.')}
                    >
                      Copy Cozy Link Command
                    </button>
                    <button
                      type="button"
                      className="halo-btn"
                      onClick={() => copyText(JSON.stringify(room.relay), 'Relay ticket JSON copied.')}
                    >
                      Copy Relay Ticket JSON
                    </button>
                  </div>
                </div>
              )}

              <div className="halo-lobby-actions" style={{ marginTop: '0.9rem' }}>
                {!room.is_host && (
                  <button type="button" className="halo-btn halo-btn-primary" onClick={toggleReady} disabled={busy}>
                    {me?.ready ? 'Unready' : 'Ready Up'}
                  </button>
                )}
                <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                  {room.is_host ? 'Close Room' : 'Leave Room'}
                </button>
              </div>
            </section>

            <section className="halo-card">
              <h2>Consoles ({room.member_count}/{room.max_players})</h2>
              <ul className="halo-roster">
                {room.members.map((m) => (
                  <li key={m.user_id}>
                    <div>
                      <span className="halo-roster-name">{m.name}</span>
                      {(m.build || m.region || (m.connected && typeof m.max_frame_bytes === 'number' && m.max_frame_bytes > 0)) && (
                        <p style={{ fontSize: '0.82rem', opacity: 0.78, margin: '0.15rem 0 0' }}>
                          {[
                            m.build || (m.region ? 'split2' : null),
                            m.region ? m.region.toUpperCase() : null,
                            m.connected && typeof m.max_frame_bytes === 'number' && m.max_frame_bytes > 0
                              ? `max ${m.max_frame_bytes} B`
                              : null,
                          ].filter(Boolean).join(' · ')}
                        </p>
                      )}
                    </div>
                    <div className="halo-lobby-actions">
                      {m.is_host && <span className="halo-tag host">Host</span>}
                      <span className={`halo-tag ${m.connected ? 'ready' : ''}`}>
                        {m.connected ? 'Linked' : 'Lobby'}
                      </span>
                      {m.connected && typeof m.rtt_ms === 'number' && (
                        <span className="halo-tag">{Math.round(m.rtt_ms)} ms</span>
                      )}
                      {m.region_mismatch && <span className="halo-tag">Region mismatch</span>}
                      {m.release_mismatch && <span className="halo-tag">Release mismatch</span>}
                      {!m.is_host && (
                        <span className={`halo-tag ${m.ready ? 'ready' : ''}`}>
                          {m.ready ? 'Ready' : 'Waiting'}
                        </span>
                      )}
                      {room.is_host && !m.is_host && (
                        <>
                          <button type="button" className="halo-btn" onClick={() => kick(m.user_id, false)} disabled={busy}>Kick</button>
                          <button type="button" className="halo-btn halo-btn-danger" onClick={() => kick(m.user_id, true)} disabled={busy}>Ban</button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <p style={{ fontSize: '0.86rem', opacity: 0.8, marginTop: '0.75rem' }}>
                Once linked, open TimeSplitters 2 → <strong>Arcade → System Link</strong>. Any linked console can host the match, and local split-screen + bots work right inside the game.
              </p>
            </section>

            <SetupGuideCard gameMeta={gameMeta} />
          </div>
        )}
      </div>
    </main>
  );
}
