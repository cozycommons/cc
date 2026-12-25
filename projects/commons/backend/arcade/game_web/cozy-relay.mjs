// Shared WebTransport unreliable-datagram relay client with automatic <=1.5 s WebSocket fallback.
// Speaks both Cozy Arcade framing profiles:
//   - "peer16"  (OpenBF, MW3): 2-byte BE peer_id + payload (<=1200 B)
//   - "ipv4_12" (BO1 System Link): 12-byte BE [src_ip, dst_ip, src_port, dst_port] + payload (<=4096 B)
// Oversized ipv4_12 frames (> transport.datagrams.maxDatagramSize) automatically spill onto a
// fire-and-forget unidirectional WebTransport stream ([u16 BE len][frame]) without blocking datagrams.

const DEFAULT_WT_TIMEOUT_MS = 2000;
const DEFAULT_WS_TIMEOUT_MS = 5000;
const DEFAULT_PING_INTERVAL_MS = 25000;
const DEFAULT_MAX_DATAGRAM_BYTES = 1200;
const MAX_SPILL_FRAME_BYTES = 12 + 4096;
const DEFAULT_CONNECT_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 200;
const DEFAULT_RETRY_MAX_MS = 2000;
const TERMINAL_CLOSE_CODES = new Set([4401, 4403, 4404, 4409, 4410]);

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('datagram payload must be a TypedArray or ArrayBuffer');
}

export function createArcadeRelay({
  wtUrl = null,
  wsUrl = null,
  ticket = '',
  profile = 'peer16',
  timeoutMs = DEFAULT_WT_TIMEOUT_MS,
  wsTimeoutMs = DEFAULT_WS_TIMEOUT_MS,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  connectRetries = DEFAULT_CONNECT_RETRIES,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_RETRY_MAX_MS,
  random = Math.random,
  onControl = () => {},
  onDatagram = () => {},
  onState = () => {},
  onClose = () => {},
  WebTransportImpl = globalThis.WebTransport,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  let state = 'idle'; // idle | connecting | open | closed
  let activeTransport = null; // 'wt' | 'ws' | null
  let wt = null;
  let pendingWt = null;
  let pendingWtTimer = null;
  let pendingWtAbort = null;
  let wtCtrlWriter = null;
  let wtDgramWriter = null;
  let ws = null;
  let pendingWs = null;
  let pendingWsTimer = null;
  let pendingWsAbort = null;
  let pingTimer = null;
  let retryTimer = null;
  let retryCancel = null;
  let maxDatagramSize = DEFAULT_MAX_DATAGRAM_BYTES;
  let closed = false;

  const counters = {
    wtAttempts: 0,
    wtFallbacks: 0,
    wsAttempts: 0,
    connectRetries: 0,
    datagramsSent: 0,
    datagramsReceived: 0,
    uniSpillsSent: 0,
    uniSpillsReceived: 0,
    droppedSend: 0,
  };

  function setState(next, detail = null) {
    if (state === next) return;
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

  function startPing() {
    stopPing();
    const ms = Number(pingIntervalMs);
    if (!Number.isFinite(ms) || ms <= 0) return;
    pingTimer = setInterval(() => {
      if (closed || state !== 'open') return;
      sendControl(profile === 'ipv4_12' ? { type: 'ping' } : { t: 'ping' });
    }, ms);
  }

  function stopRetrySleep() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (retryCancel) {
      const fn = retryCancel;
      retryCancel = null;
      fn();
    }
  }

  function sleepRetry(ms) {
    if (closed || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      retryCancel = resolve;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        retryCancel = null;
        resolve();
      }, ms);
    });
  }

  function abortPendingConnects(code = 1000, reason = 'closed') {
    if (pendingWtTimer !== null) {
      clearTimeout(pendingWtTimer);
      pendingWtTimer = null;
    }
    if (pendingWsTimer !== null) {
      clearTimeout(pendingWsTimer);
      pendingWsTimer = null;
    }
    const pWt = pendingWt;
    const pWs = pendingWs;
    const abortWt = pendingWtAbort;
    const abortWs = pendingWsAbort;
    pendingWt = null;
    pendingWs = null;
    pendingWtAbort = null;
    pendingWsAbort = null;
    try {
      pWt?.close?.({ closeCode: code, reason });
    } catch {
      // ignore
    }
    try {
      pWs?.close?.(code, reason);
    } catch {
      // ignore
    }
    try {
      abortWt?.();
    } catch {
      // ignore
    }
    try {
      abortWs?.();
    } catch {
      // ignore
    }
  }

  function safeClose(code, reason) {
    if (closed) return;
    closed = true;
    stopRetrySleep();
    abortPendingConnects(code, reason);
    stopPing();
    activeTransport = null;
    setState('closed', { code, reason });
    try {
      onClose({ code, reason });
    } catch {
      // ignore callback error
    }
  }

  async function tryWebTransport() {
    if (!wtUrl || typeof WebTransportImpl !== 'function') return { ok: false, terminal: false };
    counters.wtAttempts += 1;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let timer = null;
    let instance = null;
    let helloResolved = false;

    try {
      instance = new WebTransportImpl(wtUrl);
      pendingWt = instance;
      instance.closed?.catch?.(() => {});

      const handshake = (async () => {
        await instance.ready;
        if (closed) throw new Error('relay closed');
        const reportedMax = Number(instance.datagrams?.maxDatagramSize);
        if (Number.isFinite(reportedMax) && reportedMax >= 256) {
          maxDatagramSize = Math.floor(reportedMax);
        }
        const bidi = await instance.createBidirectionalStream();
        if (closed) throw new Error('relay closed');
        const writer = bidi.writable.getWriter();
        const reader = bidi.readable.getReader();

        const helloFrame = profile === 'ipv4_12'
          ? { type: 'hello', ticket }
          : { t: 'hello', ticket };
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
        pendingWtAbort = () => reject(new Error('relay closed'));
        timer = setTimeout(() => reject(new Error('webtransport handshake timeout')), Math.max(50, Number(timeoutMs) || DEFAULT_WT_TIMEOUT_MS));
        pendingWtTimer = timer;
      });

      const { writer, reader, buffered: initialBuf, firstMsg } = await Promise.race([handshake, timeout]);
      clearTimeout(timer);
      if (pendingWtTimer === timer) pendingWtTimer = null;
      pendingWtAbort = null;
      timer = null;
      if (pendingWt === instance) pendingWt = null;

      if (closed) {
        try {
          instance.close();
        } catch {
          // ignore
        }
        return { ok: true, terminal: false };
      }

      helloResolved = true;
      wt = instance;
      wtCtrlWriter = writer;
      wtDgramWriter = instance.datagrams?.writable?.getWriter?.() || null;
      activeTransport = 'wt';
      setState('open', { transport: 'wt', maxDatagramSize });
      safeControl(firstMsg);

      // Control stream read loop (drain any frames coalesced with hello before awaiting next read).
      (async () => {
        let buf = initialBuf;
        const drainLines = () => {
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              try {
                safeControl(JSON.parse(line));
              } catch {
                // ignore malformed server frame
              }
            }
            nl = buf.indexOf('\n');
          }
        };
        try {
          drainLines();
          while (!closed && wt === instance) {
            const { value, done } = await reader.read();
            if (done) {
              const tail = (buf + decoder.decode()).trim();
              if (tail) {
                try {
                  safeControl(JSON.parse(tail));
                } catch {
                  // ignore malformed trailing frame
                }
              }
              break;
            }
            buf += decoder.decode(value, { stream: true });
            drainLines();
          }
        } catch {
          // stream closed
        } finally {
          if (!closed && wt === instance) {
            let code = 1000;
            let reason = 'wt_control_closed';
            if (instance.closed) {
              try {
                const info = await Promise.race([
                  instance.closed.catch(() => ({ closeCode: 1006, reason: 'wt_error' })),
                  new Promise((r) => setTimeout(() => r(null), 250)),
                ]);
                if (info) {
                  code = info.closeCode ?? code;
                  reason = info.reason || (code === 1000 ? reason : 'wt_closed');
                }
              } catch {
                // fall back to wt_control_closed
              }
            }
            if (!closed && wt === instance) safeClose(code, reason);
          }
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
          if (!closed && wt === instance) safeClose(info?.closeCode ?? 1000, info?.reason || 'wt_closed');
        },
        () => {
          if (!closed && wt === instance) safeClose(1006, 'wt_error');
        },
      );
      return { ok: true, terminal: false };
    } catch (err) {
      if (timer !== null) {
        clearTimeout(timer);
        if (pendingWtTimer === timer) pendingWtTimer = null;
      }
      pendingWtAbort = null;
      if (pendingWt === instance) pendingWt = null;
      let closeCode = Number(err?.closeCode);
      let closeReason = typeof err?.reason === 'string' ? err.reason : '';
      if (instance && !helloResolved) {
        if (!Number.isFinite(closeCode) && instance.closed) {
          try {
            const info = await Promise.race([
              instance.closed.catch(() => null),
              new Promise((r) => setTimeout(() => r(null), 0)),
            ]);
            if (info && Number.isFinite(Number(info.closeCode))) {
              closeCode = Number(info.closeCode);
              closeReason = info.reason || closeReason;
            }
          } catch {
            // ignore
          }
        }
        try {
          instance.close();
        } catch {
          // ignore
        }
      }
      if (TERMINAL_CLOSE_CODES.has(closeCode)) {
        return { ok: false, terminal: true, code: closeCode, reason: closeReason || 'wt_rejected' };
      }
      counters.wtFallbacks += 1;
      return { ok: false, terminal: false };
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
    if (!rawUrl || typeof WebSocketImpl !== 'function') return Promise.resolve({ ok: false, terminal: false });
    counters.wsAttempts += 1;
    // Send hello ticket in-band as the first WS text frame for both profiles so reusable
    // wt2. tickets are never exposed in URL query strings or access logs.
    const targetUrl = rawUrl;
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let socket;
      let timer = null;
      try {
        socket = new WebSocketImpl(targetUrl);
      } catch {
        resolve({ ok: false, terminal: false });
        return;
      }
      pendingWs = socket;
      socket.binaryType = 'arraybuffer';

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          if (pendingWsTimer === timer) pendingWsTimer = null;
          timer = null;
        }
        if (pendingWs === socket) pendingWs = null;
        pendingWsAbort = null;
        resolve(result);
      };
      pendingWsAbort = () => finish({ ok: false, terminal: false, code: 1000, reason: 'closed' });

      const limitMs = Math.max(50, Number(wsTimeoutMs) || DEFAULT_WS_TIMEOUT_MS);
      timer = setTimeout(() => {
        if (settled || opened) return;
        try {
          socket.close(1000, 'ws_connect_timeout');
        } catch {
          // ignore
        }
        finish({ ok: false, terminal: false, code: 1006, reason: 'ws_connect_timeout' });
      }, limitMs);
      pendingWsTimer = timer;

      socket.addEventListener('open', () => {
        if (closed || settled) {
          try {
            socket.close(1000, 'closed');
          } catch {
            // ignore
          }
          finish({ ok: false, terminal: false });
          return;
        }
        opened = true;
        ws = socket;
        activeTransport = 'ws';
        if (ticket) {
          const helloFrame = profile === 'ipv4_12'
            ? { type: 'hello', ticket }
            : { t: 'hello', ticket };
          socket.send(JSON.stringify(helloFrame));
        }
        setState('open', { transport: 'ws' });
        finish({ ok: true, terminal: false });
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
        // Wait for the accompanying close event when available so close codes are preserved.
      });

      socket.addEventListener('close', (event) => {
        if (!opened) {
          const code = Number(event?.code ?? 1006);
          const reason = event?.reason || '';
          finish({
            ok: false,
            terminal: TERMINAL_CLOSE_CODES.has(code),
            code,
            reason,
          });
          return;
        }
        if (!closed && ws === socket) safeClose(event?.code ?? 1000, event?.reason || '');
      });
    });
  }

  async function connect() {
    if (closed) return null;
    setState('connecting');
    const maxRetries = Math.max(0, Math.floor(Number(connectRetries) || 0));
    const baseMs = Math.max(0, Number(retryBaseMs) || 0);
    const maxMs = Math.max(baseMs, Number(retryMaxMs) || baseMs);
    const randFn = typeof random === 'function' ? random : Math.random;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (attempt > 0) {
        counters.connectRetries += 1;
        const r = Math.min(1, Math.max(0, Number(randFn()) || 0));
        const exp = Math.min(maxMs, baseMs * (2 ** (attempt - 1)));
        const delayMs = Math.max(0, Math.round(exp * (0.5 + r)));
        await sleepRetry(delayMs);
        if (closed) return null;
      }

      const wtRes = await tryWebTransport();
      if (closed) return null;
      if (wtRes.ok) {
        startPing();
        return 'wt';
      }
      if (wtRes.terminal) {
        safeClose(wtRes.code, wtRes.reason);
        return null;
      }

      if (wsUrl) {
        const wsRes = await tryWebSocketUrl(wsUrl);
        if (closed) return null;
        if (wsRes.ok) {
          startPing();
          return 'ws';
        }
        if (wsRes.terminal) {
          safeClose(wsRes.code, wsRes.reason);
          return null;
        }
      }
    }

    if (closed) return null;
    safeClose(1006, 'all_transports_failed');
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
    wt = null;
    ws = null;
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
