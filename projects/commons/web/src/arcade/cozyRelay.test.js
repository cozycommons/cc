import { expect, it, vi } from 'vitest';
import { createArcadeRelay } from '../../../backend/arcade/game_web/cozy-relay.mjs';

function makeMockWebSocketClass({ failUrls = new Set(), onOpenSend = null } = {}) {
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = 'blob';
      this.sent = [];
      this.listeners = new Map();
      instances.push(this);
      queueMicrotask(() => {
        if (failUrls.has(url)) {
          this.readyState = 3;
          this.emit('error', {});
          this.emit('close', { code: 1006, reason: 'failed' });
          return;
        }
        this.readyState = 1;
        this.emit('open', {});
        if (onOpenSend) onOpenSend(this);
      });
    }

    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(fn);
    }

    emit(name, event) {
      for (const fn of Array.from(this.listeners.get(name) || [])) fn(event);
    }

    send(data) {
      this.sent.push(data);
    }

    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.emit('close', { code, reason });
    }
  }
  return { MockWebSocket, instances };
}

function makeMockWebTransportClass({ hang = false, rejectReady = false, maxDatagramSize = 1180, behindHello = '' } = {}) {
  const instances = [];
  class MockWebTransport {
    constructor(url) {
      this.url = url;
      this.closedCalls = 0;
      this.ctrlWrites = [];
      this.dgramWrites = [];
      this.uniStreams = [];
      let closeResolve;
      this.closed = new Promise((r) => {
        closeResolve = r;
      });
      this._closeResolve = closeResolve;
      this.ready = hang
        ? new Promise(() => {})
        : rejectReady
          ? Promise.reject(new Error('UDP blocked'))
          : Promise.resolve();
      this.datagrams = {
        maxDatagramSize,
        writable: {
          getWriter: () => ({
            write: async (bytes) => {
              this.dgramWrites.push(new Uint8Array(bytes));
            },
          }),
        },
        readable: {
          getReader: () => ({
            read: () => new Promise(() => {}),
          }),
        },
      };
      this.incomingUnidirectionalStreams = {
        getReader: () => ({
          read: () => new Promise(() => {}),
        }),
      };
      instances.push(this);
    }

    async createBidirectionalStream() {
      const encoder = new TextEncoder();
      let sentAck = false;
      const ended = new Promise((resolve) => {
        this.endControl = () => resolve({ done: true });
      });
      return {
        writable: {
          getWriter: () => ({
            write: async (chunk) => {
              this.ctrlWrites.push(new TextDecoder().decode(chunk));
            },
          }),
        },
        readable: {
          getReader: () => ({
            read: async () => {
              if (!sentAck) {
                sentAck = true;
                return { value: encoder.encode(`{"t":"hello","peer_id":0,"transport":"wt"}\n${behindHello}`), done: false };
              }
              return ended;
            },
          }),
        },
      };
    }

    async createUnidirectionalStream() {
      const writes = [];
      this.uniStreams.push(writes);
      return {
        getWriter: () => ({
          write: async (bytes) => {
            writes.push(new Uint8Array(bytes));
          },
          close: async () => {},
        }),
      };
    }

    close(info) {
      this.closedCalls += 1;
      this._closeResolve(info || { closeCode: 1000, reason: '' });
    }
  }
  return { MockWebTransport, instances };
}

it('connects immediately over WebSocket when WebTransport is unavailable (Safari/iOS)', async () => {
  const { MockWebSocket, instances } = makeMockWebSocketClass();
  const controls = [];
  const datagrams = [];
  const relay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/peer16/mw3-alpha',
    wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/mw3-alpha',
    ticket: 'wt2.test.sig',
    profile: 'peer16',
    onControl: (m) => controls.push(m),
    onDatagram: (b) => datagrams.push(b),
    WebTransportImpl: undefined,
    WebSocketImpl: MockWebSocket,
  });

  const chosen = await relay.connect();
  expect(chosen).toBe('ws');
  expect(relay.transport).toBe('ws');
  expect(relay.stats().wtAttempts).toBe(0);
  expect(instances).toHaveLength(1);
  expect(JSON.parse(instances[0].sent[0])).toEqual({ t: 'hello', ticket: 'wt2.test.sig' });

  const pkt = new Uint8Array([0, 0, 1, 2, 3]);
  expect(relay.sendDatagram(pkt)).toBe(true);
  expect(instances[0].sent[1]).toEqual(pkt);
  instances[0].emit('message', { data: JSON.stringify({ t: 'pong' }) });
  instances[0].emit('message', { data: new Uint8Array([0, 1, 9, 8]).buffer });
  expect(controls).toEqual([{ t: 'pong' }]);
  expect(datagrams).toHaveLength(1);
  relay.close();
});

it('falls back from hung WebTransport to WebSocket within timeoutMs', async () => {
  const { MockWebTransport, instances: wtInstances } = makeMockWebTransportClass({ hang: true });
  const { MockWebSocket, instances: wsInstances } = makeMockWebSocketClass();
  const relay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/peer16/openbf-1',
    wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/openbf-1',
    ticket: 'wt2.hang.sig',
    profile: 'peer16',
    timeoutMs: 60,
    WebTransportImpl: MockWebTransport,
    WebSocketImpl: MockWebSocket,
  });

  const chosen = await relay.connect();
  expect(chosen).toBe('ws');
  expect(wtInstances).toHaveLength(1);
  expect(wtInstances[0].closedCalls).toBe(1);
  expect(wsInstances).toHaveLength(1);
  expect(relay.stats().wtFallbacks).toBe(1);
  relay.close();
});

it('leaves no failed promise unheard when WebTransport is refused after the timeout', async () => {
  const unheard = vi.fn();
  process.on('unhandledRejection', unheard);
  const { MockWebSocket } = makeMockWebSocketClass();
  let refuse;
  class Refused {
    ready = new Promise((_, reject) => { refuse = reject; });
    closed = this.ready.then(() => {});
    close() {}
  }
  const relay = wtRelay({ wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/openbf-1', timeoutMs: 50, WebTransportImpl: Refused, WebSocketImpl: MockWebSocket });
  expect(await relay.connect()).toBe('ws');
  refuse(new Error('UDP blocked'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('unhandledRejection', unheard);
  relay.close();
  expect(unheard).not.toHaveBeenCalled();
});

it('uses WebTransport datagrams for normal frames and spills oversized ipv4_12 frames to uni-streams', async () => {
  const { MockWebTransport, instances } = makeMockWebTransportClass({ maxDatagramSize: 1180 });
  const controls = [];
  const onState = vi.fn();
  const relay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/ipv4_12/bo1-zm01',
    wsUrl: 'wss://relay.cozycommons.dev/ws/ipv4_12/bo1-zm01',
    ticket: 'wt2.bo1.sig',
    profile: 'ipv4_12',
    onControl: (m) => controls.push(m),
    onState,
    WebTransportImpl: MockWebTransport,
    WebSocketImpl: undefined,
  });

  const chosen = await relay.connect();
  expect(chosen).toBe('wt');
  expect(relay.maxDatagramSize).toBe(1180);
  expect(instances[0].url).toBe('https://relay.cozycommons.dev/wt/ipv4_12/bo1-zm01');
  expect(JSON.parse(instances[0].ctrlWrites[0])).toEqual({ type: 'hello', ticket: 'wt2.bo1.sig' });
  expect(controls).toEqual([{ t: 'hello', peer_id: 0, transport: 'wt' }]);

  const small = new Uint8Array(64);
  const big = new Uint8Array(2400);
  big[0] = 0xab;
  big[2399] = 0xcd;
  expect(relay.sendDatagram(small)).toBe(true);
  expect(relay.sendDatagram(big)).toBe(true);
  await Promise.resolve();
  await Promise.resolve();

  expect(instances[0].dgramWrites).toHaveLength(1);
  expect(instances[0].dgramWrites[0].byteLength).toBe(64);
  expect(instances[0].uniStreams).toHaveLength(1);
  const spilled = instances[0].uniStreams[0][0];
  expect((spilled[0] << 8) | spilled[1]).toBe(2400);
  expect(spilled[2]).toBe(0xab);
  expect(spilled[2401]).toBe(0xcd);
  expect(relay.stats().uniSpillsSent).toBe(1);
  relay.close();
});

const wtRelay = (options) => createArcadeRelay({
  wtUrl: 'https://relay.cozycommons.dev/wt/peer16/openbf-1',
  ticket: 'wt2.a.sig',
  WebSocketImpl: undefined,
  ...options,
});

it('gives the code the relay closed a WebTransport session with, though the control stream ends first', async () => {
  const { MockWebTransport, instances } = makeMockWebTransportClass();
  const onClose = vi.fn();
  await wtRelay({ onClose, WebTransportImpl: MockWebTransport }).connect();
  instances[0].endControl();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(onClose).not.toHaveBeenCalled();
  instances[0]._closeResolve({ closeCode: 4409, reason: 'replaced by a newer connection' });
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith({ code: 4409, reason: 'replaced by a newer connection' }));

  onClose.mockClear();
  await wtRelay({ onClose, WebTransportImpl: MockWebTransport }).connect();
  instances[1].endControl();
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith({ code: 1000, reason: 'wt_control_closed' }));
});

it("takes the code from the relay's last control line and hangs up", async () => {
  const { MockWebTransport, instances } = makeMockWebTransportClass({
    behindHello: '{"t":"closed","reason":"kicked"}\n{"t":"closed","code":4403,"reason":"kicked"}\n',
  });
  const onControl = vi.fn();
  const onClose = vi.fn();
  await wtRelay({ onControl, onClose, WebTransportImpl: MockWebTransport }).connect();
  expect(onClose.mock.calls).toEqual([[{ code: 4403, reason: 'kicked' }]]);
  expect(instances[0].closedCalls).toBe(1);
  expect(onControl.mock.calls.map(([m]) => m)).toEqual([expect.objectContaining({ t: 'hello' }), { t: 'closed', reason: 'kicked' }]);
});

it('reads what arrives in one piece with the hello', async () => {
  const { MockWebTransport } = makeMockWebTransportClass({ behindHello: '{"t":"joined","peer_id":1}\n' });
  const onControl = vi.fn();
  const relay = wtRelay({ onControl, WebTransportImpl: MockWebTransport });
  await relay.connect();
  expect(onControl.mock.calls.map(([m]) => m.t)).toEqual(['hello', 'joined']);
  relay.close();
});

it('closed while connecting, it sends no hello and drops the transport', async () => {
  const { MockWebTransport, instances } = makeMockWebTransportClass();
  const relay = wtRelay({ WebTransportImpl: MockWebTransport });
  const connecting = relay.connect();
  relay.close();
  expect(instances[0].closedCalls).toBeGreaterThan(0);
  expect(await connecting).toBe(null);
  expect(instances[0].ctrlWrites).toEqual([]);

  const { MockWebSocket, instances: sockets } = makeMockWebSocketClass();
  const ws = wtRelay({ wtUrl: null, wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/openbf-1', WebTransportImpl: undefined, WebSocketImpl: MockWebSocket });
  const opening = ws.connect();
  await Promise.resolve();
  ws.close();
  expect(await opening).toBe(null);
  expect(sockets[0].readyState).toBe(3);
  expect(sockets[0].sent).toEqual([]);
});

it('reconnects with bounded exponential backoff + jitter and refreshes the ticket before reconnecting', async () => {
  vi.useFakeTimers();
  try {
    const { MockWebSocket, instances } = makeMockWebSocketClass();
    const states = [];
    const onClose = vi.fn();
    let refreshCount = 0;
    const refreshTicket = vi.fn(async () => {
      refreshCount += 1;
      return {
        ticket: `wt2.fresh-${refreshCount}.sig`,
        ws_url: `wss://relay.cozycommons.dev/ws/peer16/mw3-alpha?r=${refreshCount}`,
      };
    });

    const relay = createArcadeRelay({
      wtUrl: null,
      wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/mw3-alpha',
      ticket: 'wt2.initial.sig',
      profile: 'peer16',
      reconnect: true,
      maxReconnectAttempts: 3,
      reconnectBaseMs: 100,
      reconnectMaxMs: 500,
      random: () => 0.5,
      refreshTicket,
      onState: (s, meta) => states.push([s, meta?.detail?.delayMs ?? null]),
      onClose,
      WebTransportImpl: undefined,
      WebSocketImpl: MockWebSocket,
    });

    expect(await relay.connect()).toBe('ws');
    expect(instances).toHaveLength(1);
    expect(JSON.parse(instances[0].sent[0])).toEqual({ t: 'hello', ticket: 'wt2.initial.sig' });

    // Simulate an unexpected network drop (1006).
    instances[0].emit('close', { code: 1006, reason: 'network_drop' });
    expect(relay.state).toBe('reconnecting');
    expect(onClose).not.toHaveBeenCalled();

    // Jitter formula: floor(100 * (0.5 + 0.5 * 0.5)) = 75ms.
    await vi.advanceTimersByTimeAsync(75);
    expect(refreshTicket).toHaveBeenCalledTimes(1);
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toBe('wss://relay.cozycommons.dev/ws/peer16/mw3-alpha?r=1');
    expect(JSON.parse(instances[1].sent[0])).toEqual({ t: 'hello', ticket: 'wt2.fresh-1.sig' });
    expect(relay.state).toBe('open');
    expect(relay.stats().reconnectAttempts).toBe(1);
    expect(relay.stats().reconnectSuccesses).toBe(1);

    // Terminal close code (4403 kicked) must NOT trigger reconnect.
    instances[1].emit('close', { code: 4403, reason: 'kicked' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(instances).toHaveLength(2);
    expect(relay.state).toBe('closed');
    expect(onClose).toHaveBeenCalledWith({ code: 4403, reason: 'kicked' });
  } finally {
    vi.useRealTimers();
  }
});

it('stops reconnecting after maxReconnectAttempts are exhausted or when closed explicitly', async () => {
  vi.useFakeTimers();
  try {
    const url = 'wss://relay.cozycommons.dev/ws/peer16/mw3-down';
    const { MockWebSocket, instances } = makeMockWebSocketClass({ failUrls: new Set([url]) });
    const onClose = vi.fn();
    const relay = createArcadeRelay({
      wtUrl: null,
      wsUrl: url,
      ticket: 'wt2.down.sig',
      profile: 'peer16',
      reconnect: true,
      maxReconnectAttempts: 2,
      reconnectBaseMs: 50,
      reconnectMaxMs: 200,
      random: () => 0,
      onClose,
      WebTransportImpl: undefined,
      WebSocketImpl: MockWebSocket,
    });

    await relay.connect();
    // Initial attempt fails -> schedules attempt 1 (25ms), then attempt 2 (50ms), then gives up.
    await vi.advanceTimersByTimeAsync(200);
    expect(instances).toHaveLength(3);
    expect(relay.state).toBe('closed');
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
