const RECONNECT_MS = [300, 900];
const SOCKET_READY_MS = 2500;
const ACK_TIMEOUT_MS = 5000;
const PING_MS = 30000;
const HEARTBEAT_MS = 60000;
const ICE_POLL_MS = 400;

function matches(message, attempt) {
  return !attempt || !message.payload?.attempt || message.payload.attempt === attempt;
}

// One negotiation owns one inbox, even if a socket gives way to HTTP mid-replay.
export function createCoopSignaling({
  clock: {now, setTimeout: schedule, clearTimeout: cancel},
  poll, send, openSocket, signal, since = 0, iceServers, onRoomGone,
}) {
  let consumedInboundCursor = since;
  let inbox = [];
  let waiting;
  let following;
  let keepingAlive = false;
  let pollTimer;
  let polling;
  let askIce = !iceServers?.length;
  let closed;
  let socket;
  let socketReady = false;
  let usingHttp = !openSocket;
  let reconnects = 0;
  let reconnectTimer;
  let pingTimer;
  let readyTimer;
  let counter = 0;
  const acks = new Map();
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  let releaseIce;
  const sdpPosted = new Promise(resolve => { releaseIce = resolve; });

  function finishWait(error, message) {
    cancel(waiting.timer);
    cancel(pollTimer);
    if (error) waiting.reject(error);
    else waiting.resolve({message, next: consumedInboundCursor, iceServers});
    waiting = null;
  }

  function drain() {
    if (waiting) {
      const {kind, attempt} = waiting;
      const match = inbox.findLast(m => m.kind === kind && matches(m, attempt));
      if (match) {
        inbox = inbox.filter(m => m.kind === 'ice');
        finishWait(null, match);
      }
    }
    if (!following) return;
    const {attempt, onCandidate, isDone} = following;
    for (const message of inbox) {
      if (isDone()) break;
      const {kind, payload} = message;
      if (kind !== 'ice' || !matches(message, attempt) || !payload || typeof payload !== 'object') continue;
      onCandidate(payload.candidate && typeof payload.candidate === 'object' ? payload.candidate : payload);
    }
    inbox = [];
  }

  function receive(messages, next) {
    if (closed || !Number.isSafeInteger(next) || next <= consumedInboundCursor) return;
    if (!keepingAlive) inbox.push(...messages);
    consumedInboundCursor = next;
    drain();
  }

  async function read() {
    const batch = await poll(consumedInboundCursor, askIce);
    if (closed) throw closed;
    askIce = false;
    if (batch.ice_servers?.length) iceServers = batch.ice_servers;
    // HTTP next covers a complete filtered batch, including gaps for our own posts.
    if (Array.isArray(batch.messages)) receive(batch.messages, batch.next);
  }

  function schedulePoll(delay) {
    cancel(pollTimer);
    if (closed || !usingHttp || polling) return;
    if (waiting) {
      const slow = now() - waiting.start >= 60000;
      delay ??= slow ? 3000 : 1200;
    } else if (keepingAlive) delay = HEARTBEAT_MS;
    else if (following && !following.isDone()) delay = ICE_POLL_MS;
    else return;
    pollTimer = schedule(pollOnce, delay);
  }

  async function pollOnce({preparing = false} = {}) {
    if (closed || following?.isDone()) return;
    if (polling) return polling;
    cancel(pollTimer);
    polling = read();
    try {
      await polling;
    } catch (error) {
      if (preparing) throw error;
      if (waiting) finishWait(error);
      else if (!closed && error.message === 'Unknown co-op room') roomGone();
      // Retry transient failures while trickling ICE or keeping a live room open.
    } finally {
      polling = null;
      schedulePoll();
    }
  }

  function settleAck(id, error, result) {
    const pending = acks.get(id);
    if (!pending) return;
    acks.delete(id);
    cancel(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  function dropSocket() {
    cancel(readyTimer);
    cancel(pingTimer);
    const old = socket;
    socket = null;
    socketReady = false;
    old?.close();
    for (const id of acks.keys()) settleAck(id, new Error('Socket closed before acknowledgment'));
  }

  function close(reason = new Error('Signaling closed')) {
    if (closed) return;
    closed = reason;
    signal.removeEventListener('abort', abort);
    cancel(pollTimer);
    cancel(reconnectTimer);
    dropSocket();
    if (waiting) finishWait(closed);
    ready();
    releaseIce();
  }

  function abort() { close(signal.reason); }

  function roomGone() {
    close(new Error('Unknown co-op room'));
    onRoomGone?.();
  }

  function switchToHttp() {
    dropSocket();
    usingHttp = true;
    ready();
    schedulePoll(0);
  }

  function ping() {
    try { socket.send({t: 'ping'}); } catch { switchToHttp(); return; }
    pingTimer = schedule(ping, PING_MS);
  }

  function onFrame(frame) {
    if (frame.t === 'hello') {
      // hello.next advertises the end of replay, which has not arrived yet.
      if (socketReady) return;
      cancel(readyTimer);
      socketReady = true;
      reconnects = 0;
      ready();
      pingTimer = schedule(ping, PING_MS);
    } else if (frame.t === 'signal') {
      receive([frame], frame.seq);
    } else if (frame.t === 'ack') {
      settleAck(frame.id, null, {ok: true, seq: frame.seq});
    } else if (frame.t === 'error') {
      const error = new Error(frame.detail || 'Co-op signal failed.');
      settleAck(frame.id, Object.assign(error, {status: frame.status}));
    }
  }

  function connect() {
    try {
      const current = openSocket(consumedInboundCursor, frame => {
        if (socket === current) onFrame(frame);
      }, code => {
        if (socket !== current) return;
        dropSocket();
        if (code === 4408 || code === 4410) return roomGone();
        if (code === 4409) return close(new Error('Co-op connection replaced.'));
        const delay = RECONNECT_MS[reconnects++];
        if (delay === undefined) switchToHttp();
        else reconnectTimer = schedule(connect, delay);
      });
      socket = current;
      readyTimer = schedule(switchToHttp, SOCKET_READY_MS);
    } catch {
      switchToHttp();
    }
  }

  function sendSocket(kind, payload) {
    const id = 'm' + (++counter);
    return new Promise((resolve, reject) => {
      const timer = schedule(switchToHttp, ACK_TIMEOUT_MS);
      acks.set(id, {resolve, reject, timer});
      try { socket.send({t: 'signal', id, kind, payload}); }
      catch (error) { settleAck(id, error); }
    });
  }

  async function post(kind, payload) {
    if (kind === 'ice') {
      const attempt = await sdpPosted;
      if (attempt) payload = {...payload, attempt};
    }
    if (closed) throw closed;
    let ack;
    if (socketReady) {
      try {
        ack = await sendSocket(kind, payload);
      } catch (error) {
        if (closed || typeof error.status === 'number') throw closed || error;
      }
    }
    if (!ack) ack = await send(kind, payload);
    if (closed) throw closed;
    if (kind !== 'ice') releaseIce(payload.attempt);
    return ack;
  }

  async function prepareHost() {
    if (!usingHttp) await started;
    if (closed) throw closed;
    if (usingHttp) await pollOnce({preparing: true});
    inbox = [];
    return iceServers;
  }

  function waitFor(kind, {attempt, timeoutMs, timeoutMessage = 'Room timed out. Try again.'}) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(closed);
      if (waiting) return reject(new Error('Already waiting for a co-op signal.'));
      const timer = schedule(() => finishWait(new Error(timeoutMessage)), timeoutMs);
      waiting = {kind, attempt, start: now(), timer, resolve, reject};
      drain();
      if (waiting && usingHttp && !polling) void pollOnce();
    });
  }

  function followIce(attempt, onCandidate, isDone) {
    if (closed || keepingAlive) return;
    following = {attempt, onCandidate, isDone};
    drain();
    schedulePoll();
  }

  function keepAlive() {
    following = null;
    keepingAlive = true;
    schedulePoll();
  }

  if (signal.aborted) abort();
  else {
    signal.addEventListener('abort', abort, {once: true});
    if (openSocket) connect();
  }
  return {prepareHost, post, waitFor, followIce, keepAlive, close};
}
