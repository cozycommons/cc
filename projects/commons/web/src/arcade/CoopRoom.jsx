import React, {useEffect, useRef, useState} from 'react';
import {Button} from '@/components/ui/button';
import {Toggle} from '@/components/ui/toggle';
import {createCoopSignaling} from './coopSignaling';

export const CONNECT_TIMEOUT_MS = 15000;
export const DEFAULT_ICE_SERVERS = [{urls: ['stun:stun.cloudflare.com:3478']}];
// The host's page keeps its room alive by polling, so a friend has time to find and open the link.
const GUEST_WAIT_TIMEOUT_MS = 14 * 60000;
// A home connection can drop out for a moment and come back by itself.
const RECOVER_MS = 5000;
const MAX_TRICKLE_CANDIDATES = 32;
const INPUT_RESYNC_MS = 60;

export function normalizeIceServers(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const servers = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const urls = typeof item.urls === 'string' && item.urls
      ? [item.urls]
      : Array.isArray(item.urls) ? item.urls.filter(u => typeof u === 'string' && u) : [];
    if (!urls.length) continue;
    const entry = {urls};
    if (typeof item.username === 'string' && item.username) entry.username = item.username;
    if (typeof item.credential === 'string' && item.credential) entry.credential = item.credential;
    servers.push(entry);
  }
  if (servers.length) return servers;
  return DEFAULT_ICE_SERVERS.map(server => ({urls: server.urls.slice()}));
}

export function hasTurnServer(iceServers) {
  if (!Array.isArray(iceServers)) return false;
  for (const server of iceServers) {
    const urls = typeof server?.urls === 'string' ? [server.urls] : Array.isArray(server?.urls) ? server.urls : [];
    if (urls.some(url => typeof url === 'string' && /^turns?:/i.test(url))) return true;
  }
  return false;
}

function iceFailureMessage(role, turnConfigured) {
  if (role === 'host') {
    return turnConfigured
      ? 'WebRTC (ICE) connection failed even with TURN relay configured — a firewall or VPN may be blocking relay traffic between you and Player 2.'
      : 'Direct peer-to-peer (ICE) connection failed (STUN-only, no TURN relay configured) — a strict NAT, firewall, or VPN may be blocking direct traffic between you and Player 2.';
  }
  return turnConfigured
    ? 'WebRTC (ICE) connection failed even with TURN relay configured — a firewall or VPN may be blocking relay traffic.'
    : 'Direct peer-to-peer (ICE) connection failed (STUN-only, no TURN relay configured) — a strict NAT, firewall, or VPN may be blocking direct traffic.';
}

function guestTimeoutMessage(turnConfigured) {
  return turnConfigured
    ? 'Could not connect to the host within 15 seconds (ICE negotiation timed out even with TURN relay configured). A firewall or VPN may be blocking WebRTC traffic.'
    : 'Could not connect to the host within 15 seconds (ICE negotiation timed out; STUN-only, no TURN relay configured). A strict NAT, firewall, or VPN may be blocking a direct connection.';
}

async function workerCoopRequest(coopUrl, ticket, path, method = 'GET', body) {
  const headers = {Authorization: 'Bearer ' + ticket};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const init = {method, headers};
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(coopUrl.replace(/\/+$/, '') + path, init);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw Object.assign(
      new Error(typeof data.detail === 'string' ? data.detail : 'Co-op room request failed.'),
      {status: response.status},
    );
  }
  if (response.status === 204) return undefined;
  return response.json();
}

export async function requestCoopTicket(request, game) {
  if (!game || typeof request !== 'function') return null;
  try {
    const result = await request('rooms/ticket', 'POST', {game});
    if (result?.mode === 'worker' && typeof result.coop_url === 'string' && typeof result.ticket === 'string') {
      return {
        coopUrl: result.coop_url.replace(/\/+$/, ''),
        ticket: result.ticket,
        expiresAt: typeof result.expires_at === 'number' ? result.expires_at : null,
        iceServers: Array.isArray(result.ice_servers) ? result.ice_servers : null,
      };
    }
  } catch {
    // Fall back cleanly to the FastAPI /arcade/coop endpoints.
  }
  return null;
}

export async function createWorkerCoopRoom(worker, gameId) {
  return workerCoopRequest(worker.coopUrl, worker.ticket, '', 'POST', {game_id: gameId});
}

export async function deleteWorkerCoopRoom(worker, roomCode) {
  return workerCoopRequest(worker.coopUrl, worker.ticket, '/' + encodeURIComponent(roomCode), 'DELETE');
}

function openRoomSocket(url, receive, disconnect) {
  const ws = new WebSocket(url);
  ws.onmessage = ({data}) => {
    let frame;
    try { frame = JSON.parse(data); } catch { return; }
    if (frame && typeof frame === 'object') receive(frame);
  };
  ws.onclose = ({code}) => disconnect(code);
  return {
    send: frame => ws.send(JSON.stringify(frame)),
    close: () => ws.close(),
  };
}

export function createRoomSignaling({worker, request, room, role, ...options}) {
  const code = encodeURIComponent(room);
  const path = worker ? '/' + code + '/signal' : 'coop/signal?room=' + code;
  const http = worker
    ? (...args) => workerCoopRequest(worker.coopUrl, worker.ticket, ...args)
    : request;
  return createCoopSignaling({
    ...options,
    clock: {now: Date.now, setTimeout, clearTimeout},
    iceServers: worker?.iceServers,
    openSocket: worker && typeof WebSocket === 'function'
      ? (since, receive, disconnect) => openRoomSocket(
        worker.coopUrl.replace(/^http/, 'ws') + '/' + code + '/ws?ticket='
          + encodeURIComponent(worker.ticket) + '&role=' + role + '&since=' + since,
        receive, disconnect,
      )
      : null,
    poll: (since, ice) => http(path + (worker ? '?' : '&') + 'for=' + role + '&since=' + since + (ice ? '&ice=1' : '')),
    send: (kind, payload) => http(worker ? path : 'coop/signal', 'POST', {room, from: role, kind, payload}),
  });
}

export function CoopHost({room, worker = null, player, origin, request, onRoomGone}) {
  const [status, setStatus] = useState('Preparing co-op…');
  const [roomExpired, setRoomExpired] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [turnConfigured, setTurnConfigured] = useState(() => hasTurnServer(worker?.iceServers));
  const sinceRef = useRef(0);
  const noteRef = useRef('');

  useEffect(() => {
    sinceRef.current = 0;
    setRoomExpired(false);
  }, [room]);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let port1 = null;
    let prepareTimer = null;
    let connectTimer = null;
    let connected = false;
    let answered = false;
    let activeTurn = hasTurnServer(worker?.iceServers);
    const cleanupPort = () => {
      if (!port1) return;
      const p = port1;
      port1 = null;
      p.postMessage({type: 'stop'});
      p.close();
    };

    const fail = message => {
      if (signal.aborted) return;
      clearTimeout(prepareTimer);
      clearTimeout(connectTimer);
      controller.abort();
      cleanupPort();
      setRoomExpired(false);
      if (message === 'Unknown co-op room' && onRoomGone) {
        onRoomGone(room);
        return;
      }
      if (answered) {
        // Someone did join. The host is busy playing, so offer the seat again without a click.
        noteRef.current = message + ' ';
        setRetryCount(c => c + 1);
        return;
      }
      noteRef.current = '';
      setStatus(message);
      setCanRetry(true);
    };

    async function start() {
      setCanRetry(false);
      setRoomExpired(false);
      setStatus(noteRef.current + 'Preparing co-op…');
      const transport = createRoomSignaling({
        worker, request, room, role: 'host', since: sinceRef.current, signal,
        onRoomGone: () => {
          if (connected) setRoomExpired(true);
          else fail('Unknown co-op room');
        },
      });
      const iceServers = normalizeIceServers(await transport.prepareHost());
      if (signal.aborted) return;
      activeTurn = hasTurnServer(iceServers);
      setTurnConfigured(prev => (prev === activeTurn ? prev : activeTurn));
      const channel = new MessageChannel();
      port1 = channel.port1;
      prepareTimer = setTimeout(() => {
        fail('Could not prepare the co-op stream within 15 seconds. Try again.');
      }, CONNECT_TIMEOUT_MS);

      port1.onmessage = async ({data}) => {
        if (signal.aborted) return;
        if (data.type === 'connected') {
          if (connected) return;
          connected = true;
          transport.keepAlive();
          noteRef.current = '';
          clearTimeout(connectTimer);
          connectTimer = null;
          setStatus('Player 2 connected');
          setCanRetry(false);
          return;
        }
        if (data.type === 'closed') {
          const iceFailed = data.reason === 'ice-failed';
          fail(connected
            ? 'Connection to Player 2 was lost.'
            : iceFailed
              ? iceFailureMessage('host', activeTurn)
              : 'Could not connect to Player 2. Your networks may be blocking a direct connection.');
          return;
        }
        if (data.type === 'ice' && data.candidate) {
          if (!connected) transport.post('ice', {candidate: data.candidate}).catch(() => {});
          return;
        }
        if (data.type !== 'offer') return;
        clearTimeout(prepareTimer);
        prepareTimer = null;
        try {
          const attempt = globalThis.crypto?.randomUUID?.() || (Date.now() + '-' + Math.random().toString(36).slice(2, 8));
          await transport.post('offer', {sdp: data.sdp, attempt});
          if (signal.aborted) return;
          setStatus(noteRef.current + 'Waiting for Player 2…');
          const {message: answer, next} = await transport.waitFor('answer', {
            attempt,
            timeoutMs: GUEST_WAIT_TIMEOUT_MS,
            timeoutMessage: 'Player 2 did not join in time. Try again.',
          });
          if (signal.aborted) return;
          sinceRef.current = next;
          answered = true;
          setStatus('Connecting to Player 2…');
          connectTimer = setTimeout(() => {
            fail('Could not connect to Player 2 within 15 seconds.');
          }, CONNECT_TIMEOUT_MS);
          port1?.postMessage({type: 'answer', sdp: answer.payload.sdp});
          transport.followIce(attempt, candidate => port1?.postMessage({type: 'ice', candidate}), () => connected);
        } catch (error) {
          fail(error?.message || 'Could not connect to Player 2. Try again.');
        }
      };

      // A StrictMode probe can unmount before the port reaches the frame.
      queueMicrotask(() => {
        if (!signal.aborted && player.current?.contentWindow) {
          player.current.contentWindow.postMessage({type: 'arcade-coop-host', iceServers}, origin, [channel.port2]);
        }
      });
    }

    start().catch(error => fail(error?.message || 'Could not start co-op. Try again.'));

    return () => {
      clearTimeout(prepareTimer);
      clearTimeout(connectTimer);
      controller.abort();
      cleanupPort();
    };
  }, [room, worker, player, origin, request, retryCount, onRoomGone]);

  return <div className="arcade-coop-host" data-signaling={worker ? 'worker' : 'local'} data-ice-relay={turnConfigured ? 'true' : 'false'}>
    <p role="status">{status}</p>
    {roomExpired && (
      <p className="arcade-note">
        Server restarted — you&apos;re still connected, click New invite link if Player 2 drops.
      </p>
    )}
    {canRetry && (
      <Button type="button" variant="outline" size="sm" onClick={() => setRetryCount(c => c + 1)}>
        Try again
      </Button>
    )}
  </div>;
}

const GUEST_KEY_MAP = {
  KeyW: 'KeyW', KeyA: 'KeyA', KeyS: 'KeyS', KeyD: 'KeyD', Space: 'Space', KeyQ: 'KeyQ', KeyE: 'KeyE',
  ArrowUp: 'KeyW', ArrowLeft: 'KeyA', ArrowDown: 'KeyS', ArrowRight: 'KeyD', Slash: 'Space', Comma: 'KeyQ', Period: 'KeyE',
};
const GUEST_PAD_MAP = [
  [12, 'KeyW'], [13, 'KeyS'], [14, 'KeyA'], [15, 'KeyD'],
  [0, 'Space'], [2, 'Space'], [7, 'Space'], [4, 'KeyQ'], [5, 'KeyE'],
];

export function CoopGuest({room, game = null, worker = null, request}) {
  const video = useRef(null);
  const [joining, setJoining] = useState(false);
  const [attemptId, setAttemptId] = useState(0);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [muted, setMuted] = useState(false);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [turnConfigured, setTurnConfigured] = useState(() => hasTurnServer(worker?.iceServers));
  const mutedRef = useRef(false);
  const sinceRef = useRef(0);

  useEffect(() => { sinceRef.current = 0; }, [room]);

  useEffect(() => {
    mutedRef.current = muted;
    if (video.current && !soundBlocked) video.current.muted = muted;
  }, [muted, soundBlocked]);

  useEffect(() => {
    if (!joining) return;
    const controller = new AbortController();
    const {signal} = controller;
    const stage = video.current;
    let peer = null;
    let padRaf = null;
    let recoverTimer = null;
    let syncTimer = null;
    let connected = false;
    let gotOffer = false;
    let fallbackStream = null;
    let activeTurn = hasTurnServer(worker?.iceServers);

    const fail = message => {
      if (signal.aborted) return;
      clearTimeout(connectTimer);
      clearTimeout(recoverTimer);
      clearTimeout(syncTimer);
      controller.abort();
      if (padRaf !== null) {
        cancelAnimationFrame(padRaf);
        padRaf = null;
      }
      peer?.close();
      peer = null;
      if (stage) stage.srcObject = null;
      setSoundBlocked(false);
      setStatus(message);
      setFailed(true);
      setJoining(false);
    };

    let connectTimer = null;
    const startTimer = () => {
      clearTimeout(connectTimer);
      connectTimer = setTimeout(() => {
        fail(gotOffer
          ? guestTimeoutMessage(activeTurn)
          : 'Could not reach the host within 15 seconds. Check that the host is ready and try again.');
      }, CONNECT_TIMEOUT_MS);
    };
    startTimer();

    const startPlayback = async () => {
      if (!stage || signal.aborted) return;
      stage.muted = mutedRef.current;
      if (typeof stage.play !== 'function') return;
      try {
        await stage.play();
        if (!signal.aborted && !mutedRef.current) setSoundBlocked(false);
      } catch (err) {
        if (signal.aborted) return;
        if (!mutedRef.current && err?.name === 'NotAllowedError') {
          stage.muted = true;
          setSoundBlocked(true);
          Promise.resolve(stage.play()).catch(() => {});
        }
      }
    };

    async function connect() {
      const resolvedWorker = worker || (game ? await requestCoopTicket(request, game) : null);
      if (signal.aborted) return;
      const transport = createRoomSignaling({
        worker: resolvedWorker, request, room, role: 'guest', since: sinceRef.current, signal,
      });
      const {message: offer, next, iceServers: rawServers} = await transport.waitFor('offer', {
        timeoutMs: CONNECT_TIMEOUT_MS,
        timeoutMessage: 'Could not reach the host within 15 seconds. Check that the host is ready and try again.',
      });
      if (signal.aborted) return;
      const iceServers = normalizeIceServers(rawServers);
      gotOffer = true;
      activeTurn = hasTurnServer(iceServers);
      setTurnConfigured(prev => (prev === activeTurn ? prev : activeTurn));
      peer = new RTCPeerConnection({iceServers});
      const lost = (iceFailed = false) => fail(connected
        ? 'Connection to the host was lost. Try again to reconnect.'
        : iceFailed
          ? iceFailureMessage('guest', activeTurn)
          : 'Could not connect to the host. Your networks may be blocking a direct connection.');
      const checkConnection = () => {
        clearTimeout(recoverTimer);
        if (!peer) return;
        if (peer.connectionState === 'failed' || peer.iceConnectionState === 'failed') lost(true);
        else if (peer.connectionState === 'closed') lost(false);
        else if (peer.connectionState === 'disconnected' || peer.iceConnectionState === 'disconnected') {
          recoverTimer = setTimeout(() => lost(true), RECOVER_MS);
        }
      };
      peer.onconnectionstatechange = checkConnection;
      peer.oniceconnectionstatechange = checkConnection;
      peer.ontrack = ({track, streams}) => {
        if (signal.aborted || !stage) return;
        const incoming = streams?.[0];
        if (incoming) {
          if (stage.srcObject !== incoming) stage.srcObject = incoming;
        } else if (track && typeof MediaStream === 'function') {
          if (!fallbackStream) fallbackStream = new MediaStream();
          fallbackStream.addTrack(track);
          if (stage.srcObject !== fallbackStream) stage.srcObject = fallbackStream;
        }
        void startPlayback();
      };
      peer.ondatachannel = ({channel}) => {
        const held = new Map(); // mapped code -> Set of sources
        const pressedAt = new Map();
        let seq = 0;
        const sendState = (extra = null) => {
          if (channel.readyState !== 'open') return;
          seq += 1;
          channel.send(JSON.stringify({...extra, held: Array.from(held.keys()), seq}));
        };
        const scheduleResync = () => {
          clearTimeout(syncTimer);
          syncTimer = setTimeout(() => {
            syncTimer = null;
            if (!signal.aborted && channel.readyState === 'open') sendState();
          }, INPUT_RESYNC_MS);
        };
        const send = (code, down, tap = false) => {
          const patch = {code, down};
          if (tap) patch.tap = true;
          sendState(patch);
          scheduleResync();
        };
        const setSource = (code, source, down) => {
          const sources = held.get(code);
          if (down) {
            if (sources) { sources.add(source); return; }
            held.set(code, new Set([source]));
            pressedAt.set(code, performance.now());
            send(code, true);
          } else if (sources?.delete(source) && !sources.size) {
            held.delete(code);
            const tap = (performance.now() - (pressedAt.get(code) || 0)) < 120;
            pressedAt.delete(code);
            send(code, false, tap);
          }
        };
        const releaseAll = () => {
          clearTimeout(syncTimer);
          const hadKeys = held.size > 0;
          held.clear();
          pressedAt.clear();
          if (hadKeys) sendState();
        };
        channel.onopen = () => {
          if (signal.aborted) return;
          connected = true;
          sinceRef.current = next;
          clearTimeout(connectTimer);
          stage?.focus();
          setStatus('Connected as Player 2. Use WASD, Arrows, or a Gamepad.');
        };
        channel.onclose = () => fail('The host disconnected. Try again when the host is ready.');
        for (const type of ['keydown', 'keyup']) {
          stage?.addEventListener(type, event => {
            const mapped = GUEST_KEY_MAP[event.code];
            if (!mapped) return;
            if (type === 'keydown' && (event.ctrlKey || event.metaKey || event.altKey)) return;
            event.preventDefault();
            if (event.repeat) return;
            setSource(mapped, 'key:' + event.code, type === 'keydown');
          }, {signal});
        }
        stage?.addEventListener('blur', releaseAll, {signal});
        if (navigator.getGamepads) {
          const padHeld = new Set();
          const stick = (pad, axis, sign) => sign * (pad.axes[axis] || 0) > 0.5;
          const pressed = pad => btn => pad.buttons[btn]?.pressed ||
            (btn === 12 && stick(pad, 1, -1)) || (btn === 13 && stick(pad, 1, 1)) ||
            (btn === 14 && stick(pad, 0, -1)) || (btn === 15 && stick(pad, 0, 1));
          const poll = () => {
            if (signal.aborted) return;
            const pads = Array.from(navigator.getGamepads()).filter(p => p?.connected);
            const now = new Set();
            if (pads[0]) {
              const isDown = pressed(pads[0]);
              for (const [btn, code] of GUEST_PAD_MAP) if (isDown(btn)) now.add(code);
            }
            for (const code of now) if (!padHeld.has(code)) { padHeld.add(code); setSource(code, 'pad', true); }
            for (const code of padHeld) if (!now.has(code)) { padHeld.delete(code); setSource(code, 'pad', false); }
            padRaf = pads.length ? requestAnimationFrame(poll) : null;
          };
          window.addEventListener('gamepadconnected', () => {
            if (padRaf === null) padRaf = requestAnimationFrame(poll);
          }, {signal});
          poll();
        }
      };

      const attempt = offer.payload?.attempt || null;
      let answerSent = false;
      let localIceCount = 0;

      const isIceDone = () => connected || !peer
        || peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed';

      const sendAnswer = async () => {
        if (answerSent || signal.aborted || !peer?.localDescription?.sdp) return;
        answerSent = true;
        try {
          const answerPayload = {sdp: peer.localDescription.sdp};
          if (attempt) answerPayload.attempt = attempt;
          await transport.post('answer', answerPayload);
          if (signal.aborted) return;
          // Only an answered offer is used up. Leaving earlier must find the same offer on the next Join.
          sinceRef.current = next;
          if (!connected) startTimer();
        } catch (error) {
          if (!connected) fail(error?.message || 'Could not send reply to the host. Try again.');
        }
      };
      peer.onicecandidate = ({candidate}) => {
        if (signal.aborted) return;
        if (!candidate) {
          void sendAnswer();
          return;
        }
        if (localIceCount >= MAX_TRICKLE_CANDIDATES) return;
        localIceCount += 1;
        const serialized = typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate;
        if (!connected) transport.post('ice', {candidate: serialized}).catch(() => {});
      };
      await peer.setRemoteDescription({type: 'offer', sdp: offer.payload.sdp});
      if (signal.aborted) return;
      transport.followIce(attempt, candidate => peer?.addIceCandidate?.(candidate).catch(() => {}), isIceDone);
      await peer.setLocalDescription(await peer.createAnswer());
      void sendAnswer();
    }

    connect().catch(error => fail(error?.message || 'Could not connect to the host. Try again.'));
    return () => {
      clearTimeout(connectTimer);
      clearTimeout(recoverTimer);
      clearTimeout(syncTimer);
      controller.abort();
      if (padRaf !== null) cancelAnimationFrame(padRaf);
      peer?.close();
      if (stage) stage.srcObject = null;
    };
  }, [joining, attemptId, game, worker, request, room]);

  function enableSound() {
    setMuted(false);
    mutedRef.current = false;
    const stage = video.current;
    if (!stage) { setSoundBlocked(false); return; }
    stage.muted = false;
    if (typeof stage.play === 'function') {
      Promise.resolve(stage.play())
        .then(() => setSoundBlocked(false))
        .catch(() => {});
    } else {
      setSoundBlocked(false);
    }
    stage.focus();
  }

  function startJoin() {
    setFailed(false);
    setSoundBlocked(false);
    setStatus('Connecting to the host…');
    setJoining(true);
    setAttemptId(id => id + 1);
  }

  const padActionRef = useRef(null);
  padActionRef.current = !joining ? startJoin : soundBlocked ? enableSound : null;

  useEffect(() => {
    if (!window.RTCPeerConnection || (joining && !soundBlocked)) return undefined;
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return undefined;
    if (typeof window.requestAnimationFrame !== 'function') return undefined;

    let live = true;
    let raf = null;
    const isAPressed = pad => Boolean(pad?.buttons?.[0] && (pad.buttons[0].pressed || pad.buttons[0].value > 0.5));
    const connectedPads = () => {
      try {
        return Array.from(navigator.getGamepads()).filter(p => p?.connected);
      } catch {
        return [];
      }
    };
    const prevA = new Map(connectedPads().map(pad => [pad.index, isAPressed(pad)]));

    const poll = () => {
      raf = null;
      if (!live) return;
      const pads = connectedPads();
      const activeIndices = new Set(pads.map(p => p.index));
      for (const idx of prevA.keys()) {
        if (!activeIndices.has(idx)) prevA.delete(idx);
      }
      for (const pad of pads) {
        const cur = isAPressed(pad);
        const was = prevA.get(pad.index) || false;
        prevA.set(pad.index, cur);
        if (cur && !was) {
          padActionRef.current?.();
          return;
        }
      }
      if (pads.length) raf = requestAnimationFrame(poll);
    };

    const onConnected = () => {
      if (live && raf === null) raf = requestAnimationFrame(poll);
    };
    window.addEventListener('gamepadconnected', onConnected);
    if (connectedPads().length) raf = requestAnimationFrame(poll);
    return () => {
      live = false;
      if (raf !== null && typeof window.cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      window.removeEventListener('gamepadconnected', onConnected);
    };
  }, [joining, soundBlocked]);

  function handleMuteChange(nextMuted) {
    setMuted(nextMuted);
    mutedRef.current = nextMuted;
    if (nextMuted) setSoundBlocked(false);
    const stage = video.current;
    if (!stage) return;
    stage.muted = nextMuted;
    if (!nextMuted && typeof stage.play === 'function') {
      Promise.resolve(stage.play())
        .then(() => setSoundBlocked(false))
        .catch(err => {
          if (err?.name === 'NotAllowedError') {
            stage.muted = true;
            setSoundBlocked(true);
          }
        });
    }
    stage.focus();
  }

  return <section className="portal-panel portal-panel-body" data-ice-relay={turnConfigured ? 'true' : 'false'}>
    <strong>Player 2 · Room {room}</strong>
    {!joining && <p className="arcade-note">You connect directly to the host, so your networks can see each other&apos;s internet address.</p>}
    {!window.RTCPeerConnection && <p>This browser does not support WebRTC.</p>}
    {joining && <video ref={video} tabIndex={0} autoPlay muted={muted || soundBlocked} playsInline aria-label="Player 2 game" />}
    {status && <p role="status">{status}</p>}
    <div className="arcade-coop-controls">
      <Button type="button" className="portal-host" disabled={!window.RTCPeerConnection} onClick={() => {
        if (joining) {
          setJoining(false);
          setFailed(false);
          setSoundBlocked(false);
          setStatus('');
        } else {
          startJoin();
        }
      }}>{joining ? 'Leave room' : failed ? 'Try again' : 'Join as Player 2'}</Button>
      {joining && soundBlocked && (
        <Button type="button" variant="secondary" onClick={enableSound}>Turn sound on</Button>
      )}
      {joining && !soundBlocked && (
        <Toggle type="button" variant="outline" pressed={muted} onPressedChange={handleMuteChange}>
          Mute
        </Toggle>
      )}
    </div>
  </section>;
}
