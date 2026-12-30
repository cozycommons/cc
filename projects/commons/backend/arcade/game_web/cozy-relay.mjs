// Shared WebTransport unreliable-datagram relay client with automatic <=1.5 s WebSocket fallback.
// Speaks both Cozy Arcade framing profiles:
//   - "peer16"  (OpenBF, MW3): 2-byte BE peer_id + payload (<=1200 B)
//   - "ipv4_12" (BO1 System Link): 12-byte BE [src_ip, dst_ip, src_port, dst_port] + payload (<=4096 B)
// Oversized ipv4_12 frames (> transport.datagrams.maxDatagramSize) automatically spill onto a
// fire-and-forget unidirectional WebTransport stream ([u16 BE len][frame]) without blocking datagrams.

const DEFAULT_WT_TIMEOUT_MS = 1500;
const WT_CLOSE_CODE_WAIT_MS = 250;
const DEFAULT_PING_INTERVAL_MS = 25000;
const DEFAULT_MAX_DATAGRAM_BYTES = 1200;
const MAX_SPILL_FRAME_BYTES = 12 + 4096;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 15000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 8;
const TERMINAL_CLOSE_CODES = new Set([4401, 4403, 4404, 4409, 4410, 4413, 4429]);

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('datagram payload must be a TypedArray or ArrayBuffer');
}

function appendTicket(url, ticket) {
  if (!url || !ticket) return url;
  const parsed = new URL(url, globalThis.location?.href || 'https://cozycommons.dev');
  if (!parsed.searchParams.has('ticket')) parsed.searchParams.set('ticket', ticket);
  return parsed.toString();
}

export function createArcadeRelay({
  wtUrl = null,
  wsUrl = null,
  ticket = '',
  profile = 'peer16',
  timeoutMs = DEFAULT_WT_TIMEOUT_MS,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  reconnect = undefined,
  maxReconnectAttempts = DEFAULT_MAX_RECONNECT_ATTEMPTS,
  reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
  reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  refreshTicket = null,
  random = Math.random,
  onControl = () => {},
  onDatagram = () => {},
  onState = () => {},
  onClose = () => {},
  WebTransportImpl = globalThis.WebTransport,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const autoReconnect = reconnect === undefined ? typeof refreshTicket === 'function' : Boolean(reconnect);
  const maxAttempts = Math.max(0, Math.floor(Number(maxReconnectAttempts) || 0));
  const baseBackoffMs = Math.max(0, Number(reconnectBaseMs) || DEFAULT_RECONNECT_BASE_MS);
  const maxBackoffMs = Math.max(baseBackoffMs, Number(reconnectMaxMs) || DEFAULT_RECONNECT_MAX_MS);

  let currentWtUrl = wtUrl;
  let currentWsUrl = wsUrl;
  let currentTicket = ticket;
  let state = 'idle'; // idle | connecting | open | reconnecting | closed
  let activeTransport = null; // 'wt' | 'ws' | null
  let wt = null;
  let wtCtrlWriter = null;
  let wtDgramWriter = null;
  let ws = null;
  let pending = null; // the transport still being opened
  let pingTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let maxDatagramSize = DEFAULT_MAX_DATAGRAM_BYTES;
  let closed = false;

  const counters = {
    wtAttempts: 0,
    wtFallbacks: 0,
    wsAttempts: 0,
    datagramsSent: 0,
    datagramsReceived: 0,
    uniSpillsSent: 0,
    uniSpillsReceived: 0,
    droppedSend: 0,
    reconnectAttempts: 0,
    reconnectSuccesses: 0,
  };

  function setState(next, detail = null) {
    if (state === next && next !== 'reconnecting') return;
    state = next;
    try {
      onState(next, { transport: activeTransport, detail });
    } catch {
      // keep transport loop resilient to observer errors
    }
  }

  function safeControl(msg) {
    try {
      onControl(msg);
    } catch {
      // ignore callback error
    }
  }

  function safeDatagram(bytes) {
    counters.datagramsReceived += 1;
    try {
      onDatagram(bytes);
    } catch {
      // ignore callback error
    }
  }

  function stopPing() {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function stopReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function startPing() {
    stopPing();
    const ms = Number(pingIntervalMs);
    if (!Number.isFinite(ms) || ms <= 0) return;
    pingTimer = setInterval(() => {
      if (closed || state !== 'open') return;
      sendControl(profile === 'ipv4_12' ? { type: 'ping' } : { t: 'ping' });
    }, ms);
  }

  function clearActiveTransport() {
    stopPing();
    wt = null;
    ws = null;
    wtCtrlWriter = null;
    wtDgramWriter = null;
    activeTransport = null;
  }

  function safeClose(code, reason) {
    if (closed) return;
    closed = true;
    stopReconnectTimer();
    clearActiveTransport();
    setState('closed', { code, reason });
    try {
      onClose({ code, reason });
    } catch {
      // ignore callback error
    }
  }

  function applyTicketUpdate(refreshed) {
    if (typeof refreshed === 'string' && refreshed) {
      currentTicket = refreshed;
      return;
    }
    if (refreshed && typeof refreshed === 'object') {
      if (typeof refreshed.ticket === 'string' && refreshed.ticket) currentTicket = refreshed.ticket;
      const nextWt = refreshed.wtUrl ?? refreshed.wt_url;
      const nextWs = refreshed.wsUrl ?? refreshed.ws_url;
      if (typeof nextWt === 'string' && nextWt) currentWtUrl = nextWt;
      if (typeof nextWs === 'string' && nextWs) currentWsUrl = nextWs;
    }
  }

  function handleUnexpectedDrop(code, reason) {
    if (closed) return;
    clearActiveTransport();
    if (!autoReconnect || TERMINAL_CLOSE_CODES.has(code) || reconnectAttempt >= maxAttempts) {
      safeClose(code, reason);
      return;
    }
    reconnectAttempt += 1;
    counters.reconnectAttempts += 1;
    const exp = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, reconnectAttempt - 1));
    const jitterFactor = 0.5 + 0.5 * Math.min(1, Math.max(0, Number(random()) || 0));
    const delayMs = Math.floor(exp * jitterFactor);
    setState('reconnecting', {
      attempt: reconnectAttempt,
      maxAttempts,
      delayMs,
      code,
      reason,
    });
    stopReconnectTimer();
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (closed) return;
      if (typeof refreshTicket === 'function') {
        try {
          const refreshed = await refreshTicket({ attempt: reconnectAttempt, code, reason });
          if (closed) return;
          applyTicketUpdate(refreshed);
        } catch (err) {
          if (closed) return;
          const status = Number(err?.status);
          if (err?.terminal === true || status === 403 || status === 404) {
            safeClose(status === 403 ? 4403 : 4404, err?.message || 'ticket_refresh_rejected');
            return;
          }
          handleUnexpectedDrop(1006, 'ticket_refresh_failed');
          return;
        }
      }
      if (closed) return;
      const chosen = await openOnce();
      if (closed) return;
      if (chosen) {
        reconnectAttempt = 0;
        counters.reconnectSuccesses += 1;
        startPing();
      } else {
        handleUnexpectedDrop(1006, 'all_transports_failed');
      }
    }, delayMs);
  }

  async function tryWebTransport() {
    if (!currentWtUrl || typeof WebTransportImpl !== 'function') return false;
    counters.wtAttempts += 1;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let timer = null;
    let instance = null;
    let helloResolved = false;

    try {
      instance = new WebTransportImpl(currentWtUrl);
      pending = instance;
      // Safari reports a promise that fails unheard as an error of the page.
      instance.closed?.then?.(() => {}, () => {});

      const handshake = (async () => {
        await instance.ready;
        const reportedMax = Number(instance.datagrams?.maxDatagramSize);
        if (Number.isFinite(reportedMax) && reportedMax >= 256) {
          maxDatagramSize = Math.floor(reportedMax);
        }
        const bidi = await instance.createBidirectionalStream();
        const writer = bidi.writable.getWriter();
        const reader = bidi.readable.getReader();
        // A hello sent after close() would take the seat from the line that follows this one.
        if (closed) throw new Error('closed while connecting');

        const helloFrame = profile === 'ipv4_12'
          ? { type: 'hello', ticket: currentTicket }
          : { t: 'hello', ticket: currentTicket };
        await writer.write(encoder.encode(`${JSON.stringify(helloFrame)}\n`));

        // Wait for the server's first newline-delimited hello control frame before declaring WT healthy.
        let buffered = '';
        let firstMsg = null;
        while (!firstMsg) {
          const { value, done } = await reader.read();
          if (done) throw new Error('control stream closed before hello');
          buffered += decoder.decode(value, { stream: true });
          const nl = buffered.indexOf('\n');
          if (nl !== -1) {
            const line = buffered.slice(0, nl).trim();
            buffered = buffered.slice(nl + 1);
            if (line) firstMsg = JSON.parse(line);
          }
        }
        return { writer, reader, buffered, firstMsg };
      })();
      handshake.catch(() => {});

      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('webtransport handshake timeout')), Math.max(50, Number(timeoutMs) || DEFAULT_WT_TIMEOUT_MS));
      });

      const { writer, reader, buffered: initialBuf, firstMsg } = await Promise.race([handshake, timeout]);
      clearTimeout(timer);
      timer = null;

      if (closed) {
        try {
          instance.close();
        } catch {
          // ignore
        }
        return true;
      }

      helloResolved = true;
      wt = instance;
      pending = null;
      wtCtrlWriter = writer;
      wtDgramWriter = instance.datagrams?.writable?.getWriter?.() || null;
      activeTransport = 'wt';
      setState('open', { transport: 'wt', maxDatagramSize });
      safeControl(firstMsg);

      // Control stream read loop.
      (async () => {
        let buf = initialBuf;
        try {
          while (!closed && wt === instance) {
            // What came in one piece with the hello is read before waiting for more.
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) {
                try {
                  const msg = JSON.parse(line);
                  // The relay's last line has the code that Chrome often loses with the session.
                  if ((msg.t ?? msg.type) === 'closed' && Number.isInteger(msg.code)) close(msg.code, msg.reason || '');
                  else safeControl(msg);
                } catch {
                  // ignore malformed server frame
                }
              }
              nl = buf.indexOf('\n');
            }
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
          }
        } catch {
          // stream closed
        } finally {
          // The stream often ends before the session does, and only the session's close code says why.
          if (!closed && wt === instance) {
            await Promise.race([
              Promise.resolve(instance.closed).catch(() => null),
              new Promise((resolve) => setTimeout(resolve, WT_CLOSE_CODE_WAIT_MS)),
            ]);
          }
          if (!closed && wt === instance) handleUnexpectedDrop(1000, 'wt_control_closed');
        }
      })();

      // Unreliable datagram read loop.
      const dgramReader = instance.datagrams?.readable?.getReader?.();
      if (dgramReader) {
        (async () => {
          try {
            while (!closed && wt === instance) {
              const { value, done } = await dgramReader.read();
              if (done) break;
              if (value) safeDatagram(toBytes(value));
            }
          } catch {
            // session closed
          }
        })();
      }

      // Unidirectional spill stream read loop ([u16 BE len][frame]).
      const uniReader = instance.incomingUnidirectionalStreams?.getReader?.();
      if (uniReader) {
        (async () => {
          try {
            while (!closed && wt === instance) {
              const { value: stream, done } = await uniReader.read();
              if (done) break;
              if (stream) readSpillStream(stream);
            }
          } catch {
            // session closed
          }
        })();
      }

      instance.closed?.then(
        (info) => {
          if (!closed && wt === instance) handleUnexpectedDrop(info?.closeCode ?? 1000, info?.reason || 'wt_closed');
        },
        () => {
          if (!closed && wt === instance) handleUnexpectedDrop(1006, 'wt_error');
        },
      );
      return true;
    } catch {
      if (timer !== null) clearTimeout(timer);
      if (instance && !helloResolved) {
        try {
          instance.close();
        } catch {
          // ignore
        }
      }
      counters.wtFallbacks += 1;
      return false;
    } finally {
      if (pending === instance) pending = null;
    }
  }

  async function readSpillStream(stream) {
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const bytes = toBytes(value);
        total += bytes.byteLength;
        if (total > MAX_SPILL_FRAME_BYTES + 2) return;
        chunks.push(bytes);
      }
      if (total < 3) return;
      const joined = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        joined.set(c, off);
        off += c.byteLength;
      }
      const expected = (joined[0] << 8) | joined[1];
      if (expected > 0 && expected <= joined.byteLength - 2) {
        counters.uniSpillsReceived += 1;
        safeDatagram(joined.subarray(2, 2 + expected));
      }
    } catch {
      // ignore aborted spill stream
    }
  }

  function tryWebSocketUrl(rawUrl) {
    if (!rawUrl || typeof WebSocketImpl !== 'function') return Promise.resolve(false);
    counters.wsAttempts += 1;
    const targetUrl = profile === 'ipv4_12' ? appendTicket(rawUrl, currentTicket) : rawUrl;
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let socket;
      try {
        socket = new WebSocketImpl(targetUrl);
      } catch {
        resolve(false);
        return;
      }
      socket.binaryType = 'arraybuffer';
      pending = socket;

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (pending === socket) pending = null;
        resolve(ok);
      };

      socket.addEventListener('open', () => {
        if (closed) {
          socket.close(1000, 'closed');
          finish(true);
          return;
        }
        opened = true;
        ws = socket;
        activeTransport = 'ws';
        if (profile !== 'ipv4_12' && currentTicket) {
          socket.send(JSON.stringify({ t: 'hello', ticket: currentTicket }));
        }
        setState('open', { transport: 'ws' });
        finish(true);
      });

      socket.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          try {
            safeControl(JSON.parse(event.data));
          } catch {
            // ignore malformed control JSON
          }
          return;
        }
        if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
          safeDatagram(toBytes(event.data));
        }
      });

      socket.addEventListener('error', () => {
        if (!opened) finish(false);
      });

      socket.addEventListener('close', (event) => {
        if (!opened) {
          finish(false);
          return;
        }
        if (!closed && ws === socket) handleUnexpectedDrop(event?.code ?? 1000, event?.reason || '');
      });
    });
  }

  async function openOnce() {
    if (closed) return null;
    setState('connecting');
    if (await tryWebTransport()) return 'wt';
    if (closed) return null;
    if (currentWsUrl && (await tryWebSocketUrl(currentWsUrl))) return 'ws';
    return null;
  }

  async function connect() {
    if (closed) return null;
    if (!currentTicket && typeof refreshTicket === 'function') {
      try {
        const refreshed = await refreshTicket({ attempt: 0, code: 0, reason: 'connect' });
        if (closed) return null;
        applyTicketUpdate(refreshed);
      } catch (err) {
        if (closed) return null;
        const status = Number(err?.status);
        if (err?.terminal === true || status === 403 || status === 404) {
          safeClose(status === 403 ? 4403 : 4404, err?.message || 'ticket_refresh_rejected');
          return null;
        }
      }
    }
    const chosen = await openOnce();
    if (closed) return null;
    if (chosen) {
      reconnectAttempt = 0;
      startPing();
      return chosen;
    }
    handleUnexpectedDrop(1006, 'all_transports_failed');
    return null;
  }

  function sendDatagram(payload) {
    if (closed || state !== 'open') return false;
    const bytes = toBytes(payload);
    if (activeTransport === 'wt' && wt) {
      if (bytes.byteLength <= maxDatagramSize && wtDgramWriter) {
        counters.datagramsSent += 1;
        wtDgramWriter.write(bytes).catch(() => {
          counters.droppedSend += 1;
        });
        return true;
      }
      if (bytes.byteLength <= MAX_SPILL_FRAME_BYTES && typeof wt.createUnidirectionalStream === 'function') {
        counters.uniSpillsSent += 1;
        counters.datagramsSent += 1;
        const framed = new Uint8Array(2 + bytes.byteLength);
        framed[0] = (bytes.byteLength >> 8) & 0xff;
        framed[1] = bytes.byteLength & 0xff;
        framed.set(bytes, 2);
        wt.createUnidirectionalStream()
          .then(async (stream) => {
            const w = stream.getWriter();
            await w.write(framed);
            await w.close();
          })
          .catch(() => {
            counters.droppedSend += 1;
          });
        return true;
      }
      counters.droppedSend += 1;
      return false;
    }
    if (activeTransport === 'ws' && ws && ws.readyState === 1) {
      counters.datagramsSent += 1;
      ws.send(bytes);
      return true;
    }
    counters.droppedSend += 1;
    return false;
  }

  function sendControl(message) {
    if (closed || state !== 'open') return false;
    const encoded = JSON.stringify(message);
    if (activeTransport === 'wt' && wtCtrlWriter) {
      const bytes = new TextEncoder().encode(`${encoded}\n`);
      wtCtrlWriter.write(bytes).catch(() => {});
      return true;
    }
    if (activeTransport === 'ws' && ws && ws.readyState === 1) {
      ws.send(encoded);
      return true;
    }
    return false;
  }

  function close(code = 1000, reason = '') {
    if (closed) return;
    const curWt = wt;
    const curWs = ws;
    const opening = pending;
    wt = null;
    ws = null;
    pending = null;
    wtCtrlWriter = null;
    wtDgramWriter = null;
    safeClose(code, reason);
    try {
      curWt?.close?.({ closeCode: code, reason });
    } catch {
      // ignore
    }
    try {
      curWs?.close?.(code, reason);
    } catch {
      // ignore
    }
    try {
      opening?.close?.();
    } catch {
      // ignore
    }
  }

  return {
    connect,
    sendDatagram,
    sendControl,
    close,
    get state() {
      return state;
    },
    get transport() {
      return activeTransport;
    },
    get maxDatagramSize() {
      return maxDatagramSize;
    },
    stats() {
      return { ...counters, state, transport: activeTransport, maxDatagramSize };
    },
  };
}
