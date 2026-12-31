import React, {useEffect, useRef, useState} from 'react';
import {Button} from '@/components/ui/button';
import {Toggle} from '@/components/ui/toggle';

export const CONNECT_TIMEOUT_MS = 15000;
export const DEFAULT_ICE_SERVERS = [{urls: ['stun:stun.cloudflare.com:3478']}];
// The host's page keeps its room alive by polling, so a friend has time to find and open the link.
const GUEST_WAIT_TIMEOUT_MS = 14 * 60000;
const POLL_INTERVAL_MS = 1200;
const SLOW_POLL_AFTER_MS = 60000;
const SLOW_POLL_INTERVAL_MS = 3000;
const ICE_POLL_INTERVAL_MS = 400;
const HEARTBEAT_MS = 60000;
const WS_PING_INTERVAL_MS = 30000;
const WS_READY_TIMEOUT_MS = 2500;
const WS_ACK_TIMEOUT_MS = 5000;
const WS_RECONNECT_DELAYS_MS = [300, 900];
const MAX_WS_RECONNECTS = WS_RECONNECT_DELAYS_MS.length;
const WS_CLOSE_ROOM_IDLE = 4408;
const WS_CLOSE_REPLACED = 4409;
const WS_CLOSE_ROOM_CLOSED = 4410;
// A home connection can drop out for a moment and come back by itself.
const RECOVER_MS = 5000;
const MAX_TRICKLE_CANDIDATES = 32;
const INPUT_RESYNC_MS = 60;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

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

function iceCandidateFrom(message) {
  const payload = message?.payload;
  if (!payload || typeof payload !== 'object') return null;
  return payload.candidate && typeof payload.candidate === 'object' ? payload.candidate : payload;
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

function createWorkerTransport({worker, room, role, since = 0, signal, onRoomGone}) {
  let cursor = since;
  let ws = null;
  let httpFallback = typeof WebSocket !== 'function';
  let fatalError = null;
  let reconnects = 0;
  let reconnectTimer = null;
  let pingTimer = null;
  let readyTimer = null;
  let msgCounter = 0;
  let readyDone = false;
  let iceServers = normalizeIceServers(worker.iceServers);
  const buffered = [];
  const waiters = new Set();
  const signalListeners = new Set();
  const pendingAcks = new Map();

  let resolveReady = null;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });
  const finishReady = () => {
    if (readyDone) return;
    readyDone = true;
    clearTimeout(readyTimer);
    readyTimer = null;
    resolveReady?.();
  };

  const notifyWaiters = () => {
    for (const wake of Array.from(waiters)) wake();
  };

  const rejectPendingAcks = reason => {
    for (const [id, entry] of Array.from(pendingAcks.entries())) {
      clearTimeout(entry.timer);
      pendingAcks.delete(id);
      entry.reject(reason);
    }
  };

  const clearTimers = () => {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearInterval(pingTimer);
    pingTimer = null;
    clearTimeout(readyTimer);
    readyTimer = null;
  };

  const pushIncoming = message => {
    buffered.push(message);
    for (const listener of Array.from(signalListeners)) listener(message);
    notifyWaiters();
  };

  const enterHttpFallback = () => {
    if (httpFallback) return;
    httpFallback = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearInterval(pingTimer);
    pingTimer = null;
    finishReady();
    notifyWaiters();
  };

  const openSocket = () => {
    if (signal.aborted || httpFallback || fatalError) return;
    const wsBase = worker.coopUrl.replace(/^http/, 'ws');
    const url = wsBase + '/' + encodeURIComponent(room) + '/ws?ticket='
      + encodeURIComponent(worker.ticket) + '&role=' + role + '&since=' + cursor;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch {
      enterHttpFallback();
      return;
    }
    ws = socket;
    let opened = false;
    socket.onopen = () => {
      if (ws !== socket || signal.aborted) return;
      opened = true;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws === socket && socket.readyState === WebSocket.OPEN) {
          try { socket.send(JSON.stringify({t: 'ping'})); } catch { /* ignore */ }
        }
      }, WS_PING_INTERVAL_MS);
    };
    socket.onmessage = event => {
      if (ws !== socket || signal.aborted || typeof event?.data !== 'string') return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (!frame || typeof frame !== 'object') return;
      if (frame.t === 'hello') {
        if (typeof frame.next === 'number' && frame.next > cursor) cursor = frame.next;
        finishReady();
        notifyWaiters();
        return;
      }
      if (frame.t === 'signal') {
        if (typeof frame.seq === 'number' && frame.seq > cursor) cursor = frame.seq;
        pushIncoming({from: frame.from, kind: frame.kind, payload: frame.payload ?? null, seq: frame.seq});
        return;
      }
      if (frame.t === 'ack' && frame.id) {
        if (typeof frame.seq === 'number' && frame.seq > cursor) cursor = frame.seq;
        const entry = pendingAcks.get(frame.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingAcks.delete(frame.id);
          entry.resolve({ok: true, seq: frame.seq});
        }
        return;
      }
      if (frame.t === 'error' && frame.id) {
        const entry = pendingAcks.get(frame.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingAcks.delete(frame.id);
          entry.reject(Object.assign(
            new Error(typeof frame.detail === 'string' ? frame.detail : 'Co-op signal failed.'),
            {status: frame.status},
          ));
        }
      }
    };
    socket.onerror = () => {
      // Handled uniformly in onclose.
    };
    socket.onclose = event => {
      if (ws !== socket) return;
      ws = null;
      clearInterval(pingTimer);
      pingTimer = null;
      rejectPendingAcks(new Error('WebSocket closed before acknowledgment'));
      if (signal.aborted) {
        finishReady();
        notifyWaiters();
        return;
      }
      const code = event?.code ?? 1006;
      if (code === WS_CLOSE_ROOM_IDLE || code === WS_CLOSE_ROOM_CLOSED) {
        fatalError = new Error('Unknown co-op room');
        finishReady();
        onRoomGone?.();
        notifyWaiters();
        return;
      }
      if (code === WS_CLOSE_REPLACED) {
        finishReady();
        notifyWaiters();
        return;
      }
      if (opened) reconnects = 0;
      if (reconnects < MAX_WS_RECONNECTS) {
        const delay = WS_RECONNECT_DELAYS_MS[reconnects];
        reconnects += 1;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          openSocket();
        }, delay);
      } else {
        enterHttpFallback();
      }
    };
  };

  const close = () => {
    clearTimers();
    rejectPendingAcks(new Error('Signaling closed'));
    if (ws) {
      const current = ws;
      ws = null;
      try { current.close(1000, ''); } catch { /* ignore */ }
    }
    finishReady();
    notifyWaiters();
  };

  signal.addEventListener('abort', close, {once: true});

  if (!httpFallback) {
    readyTimer = setTimeout(finishReady, WS_READY_TIMEOUT_MS);
    openSocket();
  } else {
    finishReady();
  }

  async function pollHttp({includeIce = false} = {}) {
    const query = '?for=' + role + '&since=' + cursor + (includeIce ? '&ice=1' : '');
    const response = await workerCoopRequest(
      worker.coopUrl,
      worker.ticket,
      '/' + encodeURIComponent(room) + '/signal' + query,
    );
    signal.throwIfAborted();
    if (Array.isArray(response?.ice_servers) && response.ice_servers.length) {
      iceServers = normalizeIceServers(response.ice_servers);
    }
    if (typeof response?.next === 'number' && response.next > cursor) cursor = response.next;
    const messages = Array.isArray(response?.messages) ? response.messages : [];
    for (const msg of messages) pushIncoming(msg);
    return response;
  }

  async function post(kind, payload) {
    if (fatalError) throw fatalError;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const id = 'm' + (++msgCounter);
      try {
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingAcks.delete(id);
            reject(new Error('WebSocket ack timed out'));
          }, WS_ACK_TIMEOUT_MS);
          pendingAcks.set(id, {resolve, reject, timer});
          ws.send(JSON.stringify({t: 'signal', id, kind, payload}));
        });
        return result;
      } catch (err) {
        if (err && typeof err.status === 'number') throw err;
        if (signal.aborted) throw err;
      }
    }
    const response = await workerCoopRequest(
      worker.coopUrl,
      worker.ticket,
      '/' + encodeURIComponent(room) + '/signal',
      'POST',
      {room, from: role, kind, payload},
    );
    if (typeof response?.seq === 'number' && response.seq > cursor) cursor = response.seq;
    return response;
  }

  function consumeMatching(kind, attempt) {
    const matching = buffered.filter(message => message.kind === kind
      && (!attempt || !message.payload?.attempt || message.payload.attempt === attempt));
    if (!matching.length) return null;
    const match = matching[matching.length - 1];
    const matchAttempt = attempt || match.payload?.attempt || null;
    const ice = [];
    const remaining = [];
    for (const message of buffered) {
      if (message === match) continue;
      if (message.kind === 'ice' && (!matchAttempt || !message.payload?.attempt || message.payload.attempt === matchAttempt)) {
        const candidate = iceCandidateFrom(message);
        if (candidate) ice.push(candidate);
        continue;
      }
      if (message.kind === kind && (!attempt || !message.payload?.attempt || message.payload.attempt === attempt)) {
        continue;
      }
      remaining.push(message);
    }
    buffered.length = 0;
    for (const item of remaining) buffered.push(item);
    return {message: match, ice, next: cursor, iceServers};
  }

  async function waitFor(kind, {attempt = null, timeoutMs, timeoutMessage = 'Room timed out. Try again.'}) {
    const started = Date.now();
    const deadline = started + timeoutMs;
    let askedIce = Boolean(worker.iceServers?.length);
    while (!signal.aborted && Date.now() < deadline) {
      const found = consumeMatching(kind, attempt);
      if (found) return found;
      if (fatalError) throw fatalError;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (!httpFallback) {
        await new Promise((resolve, reject) => {
          if (signal.aborted) { reject(signal.reason); return; }
          let timer = null;
          const cleanup = () => {
            clearTimeout(timer);
            waiters.delete(onWake);
            signal.removeEventListener('abort', onAbort);
          };
          const onWake = () => { cleanup(); resolve(); };
          const onAbort = () => { cleanup(); reject(signal.reason); };
          timer = setTimeout(onWake, remaining);
          waiters.add(onWake);
          signal.addEventListener('abort', onAbort, {once: true});
        });
        continue;
      }
      await pollHttp({includeIce: !askedIce});
      askedIce = true;
      const polled = consumeMatching(kind, attempt);
      if (polled) return polled;
      const left = deadline - Date.now();
      if (left <= 0) break;
      const interval = Date.now() - started < SLOW_POLL_AFTER_MS ? POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
      await sleep(Math.min(interval, left), signal);
    }
    signal.throwIfAborted();
    throw new Error(timeoutMessage);
  }

  function followIce(attempt, onCandidate, isDone) {
    const deliver = message => {
      if (message.kind !== 'ice') return false;
      if (attempt && message.payload?.attempt && message.payload.attempt !== attempt) return false;
      const candidate = iceCandidateFrom(message);
      if (candidate) onCandidate(candidate);
      return true;
    };
    const remaining = [];
    for (const message of buffered) {
      if (!deliver(message)) remaining.push(message);
    }
    buffered.length = 0;
    for (const item of remaining) buffered.push(item);

    const listener = message => {
      if (signal.aborted || isDone()) {
        signalListeners.delete(listener);
        return;
      }
      deliver(message);
    };
    signalListeners.add(listener);
    signal.addEventListener('abort', () => signalListeners.delete(listener), {once: true});

    (async () => {
      while (!signal.aborted && !isDone()) {
        if (!httpFallback) {
          try {
            await new Promise((resolve, reject) => {
              if (signal.aborted) { reject(signal.reason); return; }
              const cleanup = () => {
                waiters.delete(onWake);
                signal.removeEventListener('abort', onAbort);
              };
              const onWake = () => { cleanup(); resolve(); };
              const onAbort = () => { cleanup(); reject(signal.reason); };
              waiters.add(onWake);
              signal.addEventListener('abort', onAbort, {once: true});
            });
          } catch {
            return;
          }
          continue;
        }
        try {
          await sleep(ICE_POLL_INTERVAL_MS, signal);
        } catch {
          return;
        }
        if (signal.aborted || isDone()) return;
        try {
          await pollHttp();
        } catch {
          // Transient poll errors during ICE trickle are retried until connected or connectTimer fires.
        }
      }
      signalListeners.delete(listener);
    })();
  }

  return {
    waitReady: () => readyPromise,
    getIceServers: () => iceServers,
    getCursor: () => cursor,
    isHttpFallback: () => httpFallback,
    post,
    pollHttp,
    waitFor,
    followIce,
    close,
  };
}

// The API requires a Commons session. Keep it here, outside the game frame.
// Offers/answers are sent immediately and ICE candidates trickle in parallel.
async function waitForSignal(request, room, role, kind, {
  since = 0,
  attempt = null,
  includeIce = false,
  timeoutMs,
  timeoutMessage = 'Room timed out. Try again.',
  signal,
}) {
  let cursor = since;
  let iceServers = null;
  let askedIce = false;
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (!signal.aborted && Date.now() < deadline) {
    const iceQuery = includeIce && !askedIce ? '&ice=1' : '';
    askedIce = true;
    const response = await request(
      'coop/signal?room=' + encodeURIComponent(room) + '&for=' + role + '&since=' + cursor + iceQuery
    );
    signal.throwIfAborted();
    if (Array.isArray(response.ice_servers)) iceServers = response.ice_servers;
    const messages = Array.isArray(response.messages) ? response.messages : [];
    const matching = messages.filter(message => message.kind === kind &&
      (!attempt || !message.payload?.attempt || message.payload.attempt === attempt));
    const match = matching[matching.length - 1];
    if (typeof response.next === 'number') cursor = response.next;
    if (match) {
      const matchAttempt = attempt || match.payload?.attempt || null;
      const ice = messages
        .filter(message => message.kind === 'ice' &&
          (!matchAttempt || !message.payload?.attempt || message.payload.attempt === matchAttempt))
        .map(iceCandidateFrom)
        .filter(Boolean);
      return {message: match, ice, next: cursor, iceServers: normalizeIceServers(iceServers)};
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const interval = Date.now() - started < SLOW_POLL_AFTER_MS ? POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
    await sleep(Math.min(interval, remaining), signal);
  }
  signal.throwIfAborted();
  throw new Error(timeoutMessage);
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
    let heartbeatTimer = null;
    let connected = false;
    let answered = false;
    let currentAttempt = null;
    let offerReady = null;
    let resolveOfferReady = null;
    let transport = null;
    let activeTurn = hasTurnServer(worker?.iceServers);
    const resetOfferReady = () => {
      offerReady = new Promise(resolve => { resolveOfferReady = resolve; });
    };
    resetOfferReady();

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
      clearTimeout(heartbeatTimer);
      controller.abort();
      transport?.close();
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

    async function heartbeat() {
      if (transport && !transport.isHttpFallback()) {
        // WebSocket auto-response pings keep CoopRoomDO alive without polling.
        if (!signal.aborted) heartbeatTimer = setTimeout(heartbeat, HEARTBEAT_MS);
        return;
      }
      try {
        if (transport) {
          await transport.pollHttp();
          sinceRef.current = transport.getCursor();
        } else {
          await request('coop/signal?room=' + encodeURIComponent(room) + '&for=host&since=' + sinceRef.current);
        }
      } catch (error) {
        // The peer connection works without the server. A lost room, such as after an API restart, ends only
        // the polling: if Player 2 drops later, the reconnect finds the room gone and gives it up.
        if (error?.message === 'Unknown co-op room') {
          if (!signal.aborted) setRoomExpired(true);
          return;
        }
      }
      if (!signal.aborted) heartbeatTimer = setTimeout(heartbeat, HEARTBEAT_MS);
    }

    async function pollTrickleIce(attempt) {
      while (!signal.aborted && !connected) {
        try {
          await sleep(ICE_POLL_INTERVAL_MS, signal);
        } catch {
          return;
        }
        if (signal.aborted || connected) return;
        try {
          const response = await request(
            'coop/signal?room=' + encodeURIComponent(room) + '&for=host&since=' + sinceRef.current
          );
          if (signal.aborted || connected) return;
          if (typeof response?.next === 'number') sinceRef.current = response.next;
          const messages = Array.isArray(response?.messages) ? response.messages : [];
          for (const message of messages) {
            if (message.kind !== 'ice') continue;
            if (attempt && message.payload?.attempt && message.payload.attempt !== attempt) continue;
            const candidate = iceCandidateFrom(message);
            if (candidate) port1?.postMessage({type: 'ice', candidate});
          }
        } catch {
          // Transient poll errors during ICE trickle are retried until connected or connectTimer fires.
        }
      }
    }

    async function start() {
      setCanRetry(false);
      setRoomExpired(false);
      setStatus(noteRef.current + 'Preparing co-op…');
      let iceServers;
      if (worker) {
        transport = createWorkerTransport({
          worker,
          room,
          role: 'host',
          since: sinceRef.current,
          signal,
          onRoomGone: () => {
            if (connected) {
              if (!signal.aborted) setRoomExpired(true);
            } else {
              fail('Unknown co-op room');
            }
          },
        });
        await transport.waitReady();
        if (signal.aborted) return;
        sinceRef.current = transport.getCursor();
        iceServers = transport.getIceServers();
      } else {
        const init = await request(
          'coop/signal?room=' + encodeURIComponent(room) + '&for=host&since=' + sinceRef.current + '&ice=1'
        );
        if (signal.aborted) return;
        if (typeof init?.next === 'number') sinceRef.current = init.next;
        iceServers = normalizeIceServers(init?.ice_servers);
      }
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
          heartbeatTimer = setTimeout(heartbeat, HEARTBEAT_MS);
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
          offerReady.then(() => {
            if (signal.aborted || connected || !currentAttempt) return;
            const icePayload = {candidate: data.candidate, attempt: currentAttempt};
            if (transport) {
              transport.post('ice', icePayload).catch(() => {});
            } else {
              request('coop/signal', 'POST', {
                room, from: 'host', kind: 'ice', payload: icePayload,
              }).catch(() => {});
            }
          });
          return;
        }
        if (data.type !== 'offer') return;
        clearTimeout(prepareTimer);
        prepareTimer = null;
        try {
          const attempt = globalThis.crypto?.randomUUID?.() || (Date.now() + '-' + Math.random().toString(36).slice(2, 8));
          currentAttempt = attempt;
          const offerPayload = {sdp: data.sdp, attempt};
          const posted = transport
            ? await transport.post('offer', offerPayload)
            : await request('coop/signal', 'POST', {
              room, from: 'host', kind: 'offer', payload: offerPayload,
            });
          if (signal.aborted) return;
          const afterOffer = typeof posted?.seq === 'number' ? posted.seq : sinceRef.current;
          sinceRef.current = afterOffer;
          resolveOfferReady?.();
          setStatus(noteRef.current + 'Waiting for Player 2…');
          const {message: answer, ice: initialIce, next} = transport
            ? await transport.waitFor('answer', {
              attempt,
              timeoutMs: GUEST_WAIT_TIMEOUT_MS,
              timeoutMessage: 'Player 2 did not join in time. Try again.',
            })
            : await waitForSignal(request, room, 'host', 'answer', {
              since: afterOffer,
              attempt,
              timeoutMs: GUEST_WAIT_TIMEOUT_MS,
              timeoutMessage: 'Player 2 did not join in time. Try again.',
              signal,
            });
          sinceRef.current = next;
          if (signal.aborted) return;
          answered = true;
          setStatus('Connecting to Player 2…');
          connectTimer = setTimeout(() => {
            fail('Could not connect to Player 2 within 15 seconds.');
          }, CONNECT_TIMEOUT_MS);
          port1?.postMessage({type: 'answer', sdp: answer.payload.sdp});
          for (const candidate of initialIce) port1?.postMessage({type: 'ice', candidate});
          if (transport) {
            transport.followIce(attempt, candidate => port1?.postMessage({type: 'ice', candidate}), () => connected);
          } else {
            void pollTrickleIce(attempt);
          }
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
      clearTimeout(heartbeatTimer);
      controller.abort();
      transport?.close();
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
    let transport = null;
    let activeTurn = hasTurnServer(worker?.iceServers);

    const fail = message => {
      if (signal.aborted) return;
      clearTimeout(connectTimer);
      clearTimeout(recoverTimer);
      clearTimeout(syncTimer);
      controller.abort();
      transport?.close();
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
      let offer;
      let initialIce;
      let next;
      let iceServers;
      if (resolvedWorker) {
        transport = createWorkerTransport({
          worker: resolvedWorker,
          room,
          role: 'guest',
          since: sinceRef.current,
          signal,
        });
        const waited = await transport.waitFor('offer', {
          timeoutMs: CONNECT_TIMEOUT_MS,
          timeoutMessage: 'Could not reach the host within 15 seconds. Check that the host is ready and try again.',
        });
        offer = waited.message;
        initialIce = waited.ice;
        next = waited.next;
        iceServers = normalizeIceServers(waited.iceServers);
      } else {
        const waited = await waitForSignal(request, room, 'guest', 'offer', {
          since: sinceRef.current,
          includeIce: true,
          timeoutMs: CONNECT_TIMEOUT_MS,
          timeoutMessage: 'Could not reach the host within 15 seconds. Check that the host is ready and try again.',
          signal,
        });
        offer = waited.message;
        initialIce = waited.ice;
        next = waited.next;
        iceServers = normalizeIceServers(waited.iceServers);
      }
      gotOffer = true;
      activeTurn = hasTurnServer(iceServers);
      setTurnConfigured(prev => (prev === activeTurn ? prev : activeTurn));
      if (signal.aborted) return;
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
          connected = true;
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
      let resolveAnswerPosted = null;
      const answerPosted = new Promise(resolve => { resolveAnswerPosted = resolve; });
      let localIceCount = 0;

      const isIceDone = () => connected || !peer
        || peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed';

      const pollHostIce = async () => {
        let cursor = next;
        while (!signal.aborted && !isIceDone()) {
          try {
            await sleep(ICE_POLL_INTERVAL_MS, signal);
          } catch {
            return;
          }
          if (signal.aborted || isIceDone()) return;
          try {
            const response = await request(
              'coop/signal?room=' + encodeURIComponent(room) + '&for=guest&since=' + cursor
            );
            if (signal.aborted || isIceDone()) return;
            if (typeof response?.next === 'number') cursor = response.next;
            const messages = Array.isArray(response?.messages) ? response.messages : [];
            for (const message of messages) {
              if (message.kind !== 'ice') continue;
              if (attempt && message.payload?.attempt && message.payload.attempt !== attempt) continue;
              const candidate = iceCandidateFrom(message);
              if (candidate) peer.addIceCandidate?.(candidate).catch(() => {});
            }
          } catch {
            // Transient poll errors during ICE trickle are retried until connected or connectTimer fires.
          }
        }
      };

      const sendAnswer = async () => {
        if (answerSent || signal.aborted || !peer?.localDescription?.sdp) return;
        answerSent = true;
        try {
          const answerPayload = {sdp: peer.localDescription.sdp};
          if (attempt) answerPayload.attempt = attempt;
          if (transport) {
            await transport.post('answer', answerPayload);
          } else {
            await request('coop/signal', 'POST', {
              room, from: 'guest', kind: 'answer', payload: answerPayload,
            });
          }
          // Only an answered offer is used up. Leaving earlier must find the same offer on the next Join.
          sinceRef.current = next;
          resolveAnswerPosted?.();
          // Finding the route took part of the 15 seconds. The host's side starts counting only now.
          if (!signal.aborted && !connected) {
            startTimer();
            if (transport) {
              transport.followIce(
                attempt,
                candidate => peer?.addIceCandidate?.(candidate).catch(() => {}),
                isIceDone,
              );
            } else {
              void pollHostIce();
            }
          }
        } catch (error) { fail(error?.message || 'Could not send reply to the host. Try again.'); }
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
        answerPosted.then(() => {
          if (signal.aborted || connected) return;
          const icePayload = {candidate: serialized};
          if (attempt) icePayload.attempt = attempt;
          if (transport) {
            transport.post('ice', icePayload).catch(() => {});
          } else {
            request('coop/signal', 'POST', {
              room, from: 'guest', kind: 'ice', payload: icePayload,
            }).catch(() => {});
          }
        });
      };
      await peer.setRemoteDescription({type: 'offer', sdp: offer.payload.sdp});
      if (signal.aborted) return;
      for (const candidate of initialIce) peer.addIceCandidate?.(candidate).catch(() => {});
      await peer.setLocalDescription(await peer.createAnswer());
      void sendAnswer();
    }

    connect().catch(error => fail(error?.message || 'Could not connect to the host. Try again.'));
    return () => {
      clearTimeout(connectTimer);
      clearTimeout(recoverTimer);
      clearTimeout(syncTimer);
      controller.abort();
      transport?.close();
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
