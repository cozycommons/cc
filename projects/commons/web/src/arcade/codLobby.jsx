import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Radio, RadioGroup } from '@/components/ui/radio';
import { getUrl } from '../api';
import MouseSetting from './MouseSetting.jsx';
import { ACCOUNT_PATH, MOUSE_GAMES, accountMouse, loadMouse, saveMouse, withAccountMouse } from './mouse.js';

export { useArcadeRequest, usePageTitle } from './arcadeRequest.js';

export const MAP_SETTLE_MS = 1000;
export const ROOM_LOST = new Set([403, 404, 409]);
export const KICKED = 'arcade_room.kicked';

// Loads now, and again when the player comes back to this tab from the game.
export function useOnReturn(session, load) {
  useEffect(() => {
    if (!session) return undefined;
    const refresh = () => {
      if (document.visibilityState === 'visible') load().catch(() => {});
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [session, load]);
}

// Another tab, device or the game itself can save first, so a refused save is applied again to the newest copy.
export function useSavedGame(request, path, session) {
  const [saved, setSaved] = useState(null);
  const [failures, setFailures] = useState(0);
  const load = useCallback(async () => {
    const doc = await request(path).catch((err) => { setFailures((n) => n + 1); throw err; });
    const next = { rev: doc.rev, files: doc.files || {} };
    setFailures(0);
    setSaved((prev) => prev?.rev > next.rev ? prev : next);
    return next;
  }, [request, path]);

  useOnReturn(session, load);
  useEffect(() => {
    if (!session || !failures) return undefined;
    const again = setTimeout(() => load().catch(() => {}), Math.min(60_000, 2500 * 2 ** failures));
    return () => clearTimeout(again);
  }, [session, failures, load]);

  const update = useCallback(async (edit) => {
    const put = async (doc) => {
      const files = edit(doc.files);
      const reply = await request(path, 'PUT', { base_rev: doc.rev, files });
      setSaved((prev) => prev?.rev > reply.rev ? prev : { rev: reply.rev, files });
    };
    try {
      await put(saved);
    } catch (err) {
      if (err.status !== 409) throw err;
      await put(await load());
    }
  }, [request, path, saved, load]);

  return [saved, update, failures > 0, load];
}

// The browser copy is what the launch uses. The account copy brings it to the player's other PCs.
export function useMouse(request, session, game) {
  const on = MOUSE_GAMES.has(game);
  const [account, updateAccount] = useSavedGame(request, ACCOUNT_PATH, on ? session : null);
  const [mouse, setMouse] = useState(loadMouse);

  const change = useCallback((next) => {
    saveMouse(next);
    setMouse(next);
  }, []);
  useEffect(() => {
    const saved = accountMouse(account?.files);
    if (saved) change(saved);
  }, [account, change]);

  const keep = () => {
    if (JSON.stringify(accountMouse(account?.files)) === JSON.stringify(mouse)) return Promise.resolve();
    return updateAccount((files) => withAccountMouse(files, mouse));
  };
  return on ? { mouse, change, keep } : null;
}

export function loadMatch(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    return saved && typeof saved === 'object' ? saved : null;
  } catch {
    return null;
  }
}

export function saveMatch(key, settings) {
  try { localStorage.setItem(key, JSON.stringify(settings)); } catch { /* private window */ }
}

// Checking a room also joins it, so wait for `stop()` before leaving.
export function pollRoom(check, everyMs = 2000) {
  let pending = null;
  let id = null;
  const polling = {
    stopped: false,
    stop() {
      polling.stopped = true;
      clearInterval(id);
      return pending;
    },
  };
  const tick = () => { pending ??= check(polling).finally(() => { pending = null; }); };
  id = setInterval(tick, everyMs);
  tick();
  return polling.stop;
}

export function useMatchRequest(supabase, account) {
  const api = getUrl().replace(/\/+$/, '');
  return useCallback(async (path, method = 'GET', body, signal) => {
    const { data } = await supabase.auth.getSession();
    signal?.throwIfAborted();
    if (!data?.session?.access_token || data.session.user.id !== account) {
      throw new Error('Sign in again to open the room.');
    }
    const resp = await fetch(`${api}/arcade/${path}`, {
      method,
      signal,
      headers: {
        Authorization: `Bearer ${data.session.access_token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: JSON.stringify(body),
    }).catch((cause) => {
      signal?.throwIfAborted();
      throw new Error('Could not reach Cozy Commons. Check your connection and try again.', { cause });
    });
    const payload = await resp.json().catch(() => ({}));
    signal?.throwIfAborted();
    if (!resp.ok) {
      const { detail } = payload;
      const message = typeof detail === 'string' ? detail : detail?.message;
      throw Object.assign(new Error(message || payload.error?.message || `Request failed (${resp.status})`), {
        status: resp.status,
        code: detail?.code,
      });
    }
    return payload;
  }, [api, supabase, account]);
}

export function useMatchRoom(path, request, everyMs) {
  const [room, setRoom] = useState(null);
  const [roomProblem, setRoomProblem] = useState(null);
  const [pollError, setPollError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const stop = useRef(() => null);
  const action = useRef(null);
  const revision = useRef(0);

  useEffect(() => {
    setRoom(null);
    setActionError('');
    setBusy(false);
    return () => {
      action.current?.abort();
      action.current = null;
    };
  }, [path]);

  useEffect(() => {
    setRoomProblem(null);
    setPollError('');
    if (!path) return undefined;
    const controller = new AbortController();
    const cancel = pollRoom(async (polling) => {
      if (action.current) return;
      const before = revision.current;
      try {
        const next = await request(path, 'GET', undefined, controller.signal);
        if (polling.stopped || before !== revision.current) return;
        setRoom(next);
        setPollError('');
      } catch (err) {
        if (polling.stopped || before !== revision.current) return;
        if (ROOM_LOST.has(err.status)) {
          polling.stop();
          setRoom(null);
          setPollError('');
          setRoomProblem(err);
        } else {
          setPollError(err.message);
        }
      }
    }, everyMs);
    stop.current = cancel;
    return () => { cancel(); controller.abort(); };
  }, [path, request, everyMs, attempt]);

  const run = async (work) => {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    revision.current += 1;
    setBusy(true);
    setActionError('');
    try {
      const send = (url, method, body) => request(url, method, body, controller.signal);
      await work(send, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) setActionError(err.message);
    } finally {
      if (action.current === controller) {
        action.current = null;
        setBusy(false);
      }
    }
  };

  const retry = () => setAttempt((n) => n + 1);
  const leave = (suffix, done) => run(async (send, signal) => {
    await stop.current();
    signal.throwIfAborted();
    try {
      await send(path + suffix, 'POST');
    } catch (err) {
      if (err.status !== 404) {
        if (!signal.aborted) retry();
        throw err;
      }
    }
    if (!signal.aborted) done();
  });
  return { room, setRoom, roomProblem, error: actionError || pollError, busy, run, retry, leave };
}

export async function hostRoom(request, game, settings) {
  const { rooms = [] } = await request(`${game}/rooms`);
  const mine = rooms.find((room) => room.is_host);
  return mine
    ? request(`${game}/rooms/${encodeURIComponent(mine.code)}`, 'PATCH', settings)
    : request(`${game}/rooms`, 'POST', settings);
}

export function Pick({ label, value, options, disabled, onChange }) {
  return (
    <label className="cod-pick">
      <span>{label}</span>
      <select className="halo-select" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </label>
  );
}

export const botOptions = (max) => Array.from({ length: max + 1 }, (_, n) => ({
  id: n,
  label: n === 0 ? 'No bots' : `${n} ${n === 1 ? 'bot' : 'bots'}`,
}));

export function Tiles({ label, value, options, disabled, onChange }) {
  return (
    <RadioGroup className="cod-tiles" aria-label={label} value={value} disabled={disabled} onValueChange={onChange}>
      {options.map((option) => (
        <Radio key={option.id} value={option.id} disabled={disabled || option.locked} className="cod-tile">
          <span>
            {option.label}
            {option.note && <small>{option.note}</small>}
          </span>
        </Radio>
      ))}
    </RadioGroup>
  );
}

export function RankBar({ level, title = `Level ${level}`, fraction, left, note }) {
  return (
    <div className="cod-rank">
      <strong className="cod-rank-level">{level}</strong>
      <div>
        <p><strong>{title}</strong>{left > 0 && ` · ${left.toLocaleString('en-US')} XP to level ${level + 1}`}</p>
        <progress aria-label="Progress to the next level" max={1} value={fraction} />
        <p>{note}</p>
      </div>
    </div>
  );
}

export function ControlsPanel({ mouse, keys, title, children }) {
  return (
    <section className="halo-card" aria-label={title || 'Controls'}>
      <h2>{title || 'Keyboard and mouse'}</h2>
      {mouse && <MouseSetting {...mouse} />}
      <dl className="cod-keys">
        {keys.map(([action, key]) => <div key={action}><dt>{action}</dt><dd><kbd>{key}</kbd></dd></div>)}
      </dl>
      {children}
    </section>
  );
}

export function PartyPanel({
  room, count = room && `${room.total_human_players ?? room.member_count}/${room.max_players}`, bots = room?.settings.bots, wholeMap = true, leaveLabel, busy, onInvite, onKick, onLeave, children,
}) {
  return (
    <section className="halo-card" aria-label="Party">
      <h2>Party{room && ` · ${count}`}</h2>
      {room ? (
        <ul className="halo-roster">
          {room.members.map((m) => (
            <li key={m.user_id}>
              <span className="halo-roster-name">{m.name}</span>
              <div className="halo-lobby-actions">
                {m.is_host && <span className="halo-tag host">Host</span>}
                {m.local_players > 1 && <span className="halo-tag">{m.local_players} on one screen</span>}
                {m.files != null && !m.connected && (
                  <span className={`halo-tag ${m.files === 100 && wholeMap ? 'ready' : ''}`}>
                    {m.files < 100 ? `Getting map ${m.files}%` : wholeMap ? 'Map ready' : 'Main files ready'}
                  </span>
                )}
                {m.connected != null && (m.connected || m.files == null) && <span className={`halo-tag ${m.connected ? 'ready' : ''}`}>{m.connected ? 'In game' : 'Lobby'}</span>}
                {onKick && room.is_host && !m.is_host && (
                  <>
                    <button type="button" className="halo-btn" onClick={() => onKick(m.user_id, false)} disabled={busy}>Kick</button>
                    <button type="button" className="halo-btn halo-btn-danger" onClick={() => onKick(m.user_id, true)} disabled={busy}>Ban</button>
                  </>
                )}
              </div>
            </li>
          ))}
          {bots > 0 && <li><span className="halo-roster-name">+ {bots} {bots === 1 ? 'bot' : 'bots'}</span></li>}
        </ul>
      ) : (
        <p>Just you for now. Friends who open your link land in your match.</p>
      )}
      <div className="halo-lobby-actions">
        {onInvite && (
          <button type="button" className="halo-btn halo-btn-gold" onClick={onInvite} disabled={busy}>
            {room ? 'Copy invite link' : 'Invite friends'}
          </button>
        )}
        {room && (
          <button type="button" className="halo-btn halo-btn-danger" onClick={onLeave} disabled={busy}>
            {leaveLabel || (room.is_host ? 'Close room' : 'Leave room')}
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

export function OpenRooms({ base, rooms, describe, linkSuffix = () => '', disabled = false, onJoinCode }) {
  function submit(event) {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get('code') || '').trim().toLowerCase();
    if (disabled) return;
    if (code) onJoinCode(code);
    else event.currentTarget.elements.code?.focus();
  }
  return (
    <>
      {rooms.length > 0 && (
        <>
          <h3>Open rooms</h3>
          <ul className="halo-roster">
            {rooms.map((r) => (
              <li key={r.code}>
                <div>
                  <strong>{describe(r)}</strong>
                  <p>{r.max_players ? `${r.total_human_players ?? r.member_count}/${r.max_players}` : r.total_human_players ?? r.member_count} players · {r.is_host ? 'Your room' : r.status === 'in_progress' ? 'In match' : 'Waiting'}</p>
                </div>
                <Link
                  to={`${base}/${r.code}${linkSuffix(r)}`}
                  className="halo-btn"
                  aria-disabled={disabled || undefined}
                  onClick={(event) => { if (disabled) event.preventDefault(); }}
                >
                  {r.is_host ? 'Open' : 'Join'}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      <form className="halo-lobby-actions" onSubmit={submit}>
        <input className="halo-select" name="code" aria-label="Room code" placeholder="Room code" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={disabled} />
        <button type="submit" className="halo-btn" disabled={disabled}>Join by code</button>
      </form>
    </>
  );
}

export function guestNote(room) {
  const host = room.members.find((m) => m.is_host);
  return host?.connected
    ? `${host.name} is in the game. You can join now.`
    : `Waiting for ${host?.name || 'the host'} to press Play. You can start loading now.`;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
