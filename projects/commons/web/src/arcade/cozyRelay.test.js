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

function makeMockWebTransportClass({ hang = false, rejectReady = false, maxDatagramSize = 1180 } = {}) {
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
                return { value: encoder.encode('{"t":"hello","peer_id":0,"transport":"wt"}\n'), done: false };
              }
              return new Promise(() => {});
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

it('retries with a short jittered delay after transient capacity refusal during a reconnect storm', async () => {
  let wtCalls = 0;
  class FlakyWebTransport {
    constructor(url) {
      this.url = url;
      wtCalls += 1;
      const shouldFail = wtCalls === 1;
      let closeResolve;
      this.closed = new Promise((r) => {
        closeResolve = r;
      });
      this._closeResolve = closeResolve;
      this.ready = shouldFail ? Promise.reject(new Error('429 bare slot cap')) : Promise.resolve();
      this.datagrams = {
        maxDatagramSize: 1200,
        writable: { getWriter: () => ({ write: async () => {} }) },
        readable: { getReader: () => ({ read: () => new Promise(() => {}) }) },
      };
      this.incomingUnidirectionalStreams = {
        getReader: () => ({ read: () => new Promise(() => {}) }),
      };
    }

    async createBidirectionalStream() {
      const encoder = new TextEncoder();
      let sentAck = false;
      return {
        writable: { getWriter: () => ({ write: async () => {} }) },
        readable: {
          getReader: () => ({
            read: async () => {
              if (!sentAck) {
                sentAck = true;
                return { value: encoder.encode('{"t":"hello","peer_id":8,"transport":"wt"}\n'), done: false };
              }
              return new Promise(() => {});
            },
          }),
        },
      };
    }

    close(info) {
      this._closeResolve(info || { closeCode: 1000, reason: '' });
    }
  }

  const failUrl = 'wss://relay.cozycommons.dev/ws/peer16/openbf-storm';
  const { MockWebSocket, instances: wsInstances } = makeMockWebSocketClass({ failUrls: new Set([failUrl]) });
  const relay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/peer16/openbf-storm',
    wsUrl: failUrl,
    ticket: 'wt2.p9.sig',
    profile: 'peer16',
    connectRetries: 2,
    retryBaseMs: 20,
    retryMaxMs: 80,
    random: () => 0.5,
    WebTransportImpl: FlakyWebTransport,
    WebSocketImpl: MockWebSocket,
  });

  const t0 = Date.now();
  const chosen = await relay.connect();
  const elapsed = Date.now() - t0;
  expect(chosen).toBe('wt');
  expect(wtCalls).toBe(2);
  expect(wsInstances).toHaveLength(1);
  expect(relay.stats().connectRetries).toBe(1);
  expect(elapsed).toBeGreaterThanOrEqual(10);
  relay.close();
});

it('stops retrying immediately on terminal rejection codes and when closed mid-backoff', async () => {
  const closedEvents = [];
  class TerminalWebSocket {
    constructor() {
      this.listeners = new Map();
      queueMicrotask(() => {
        for (const fn of this.listeners.get('close') || []) fn({ code: 4403, reason: 'banned' });
      });
    }

    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(fn);
    }

    close() {}
  }

  const terminalRelay = createArcadeRelay({
    wtUrl: null,
    wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/openbf-ban',
    ticket: 'wt2.ban.sig',
    connectRetries: 3,
    retryBaseMs: 50,
    onClose: (e) => closedEvents.push(e),
    WebTransportImpl: undefined,
    WebSocketImpl: TerminalWebSocket,
  });
  expect(await terminalRelay.connect()).toBeNull();
  expect(terminalRelay.stats().wsAttempts).toBe(1);
  expect(terminalRelay.stats().connectRetries).toBe(0);
  expect(closedEvents).toEqual([{ code: 4403, reason: 'banned' }]);

  const { MockWebSocket } = makeMockWebSocketClass({ failUrls: new Set(['wss://relay.cozycommons.dev/ws/peer16/openbf-cancel']) });
  const cancelRelay = createArcadeRelay({
    wtUrl: null,
    wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/openbf-cancel',
    ticket: 'wt2.cancel.sig',
    connectRetries: 3,
    retryBaseMs: 5000,
    retryMaxMs: 5000,
    random: () => 0.5,
    WebTransportImpl: undefined,
    WebSocketImpl: MockWebSocket,
  });
  const pending = cancelRelay.connect();
  await new Promise((r) => setTimeout(r, 20));
  cancelRelay.close();
  expect(await pending).toBeNull();
  expect(cancelRelay.stats().wsAttempts).toBe(1);
});

it('preserves WebTransport session close code (e.g. 4409 replaced) when control stream closes before instance.closed settles', async () => {
  const closedEvents = [];
  let finishControlRead;
  let resolveClosed;
  class ReplacedWebTransport {
    constructor() {
      this.ready = Promise.resolve();
      this.closed = new Promise((r) => {
        resolveClosed = r;
      });
      this.datagrams = {
        maxDatagramSize: 1200,
        writable: { getWriter: () => ({ write: async () => {} }) },
        readable: { getReader: () => ({ read: () => new Promise(() => {}) }) },
      };
      this.incomingUnidirectionalStreams = {
        getReader: () => ({ read: () => new Promise(() => {}) }),
      };
    }

    async createBidirectionalStream() {
      const encoder = new TextEncoder();
      let reads = 0;
      return {
        writable: { getWriter: () => ({ write: async () => {} }) },
        readable: {
          getReader: () => ({
            read: () => {
              reads += 1;
              if (reads === 1) {
                return Promise.resolve({ value: encoder.encode('{"t":"hello","peer_id":1,"transport":"wt"}\n'), done: false });
              }
              return new Promise((r) => {
                finishControlRead = r;
              });
            },
          }),
        },
      };
    }

    close() {}
  }

  const relay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/peer16/openbf-4409',
    wsUrl: null,
    ticket: 'wt2.dup.sig',
    profile: 'peer16',
    onClose: (e) => closedEvents.push(e),
    WebTransportImpl: ReplacedWebTransport,
    WebSocketImpl: undefined,
  });

  expect(await relay.connect()).toBe('wt');
  // Simulate server closing the session with 4409: control stream EOF arrives slightly before instance.closed resolves.
  finishControlRead({ value: undefined, done: true });
  setTimeout(() => resolveClosed({ closeCode: 4409, reason: 'replaced by a newer connection' }), 15);
  await new Promise((r) => setTimeout(r, 60));

  expect(closedEvents).toEqual([{ code: 4409, reason: 'replaced by a newer connection' }]);
});

it('drains coalesced control frames in the hello chunk, aborts in-flight connects on close(), and enforces wsTimeoutMs', async () => {
  const controls = [];
  class CoalescedWebTransport {
    constructor() {
      this.ready = Promise.resolve();
      this.closed = new Promise(() => {});
      this.datagrams = {
        maxDatagramSize: 1200,
        writable: { getWriter: () => ({ write: async () => {} }) },
        readable: { getReader: () => ({ read: () => new Promise(() => {}) }) },
      };
      this.incomingUnidirectionalStreams = {
        getReader: () => ({ read: () => new Promise(() => {}) }),
      };
    }

    async createBidirectionalStream() {
      const encoder = new TextEncoder();
      let sent = false;
      return {
        writable: { getWriter: () => ({ write: async () => {} }) },
        readable: {
          getReader: () => ({
            read: () => {
              if (!sent) {
                sent = true;
                return Promise.resolve({
                  value: encoder.encode('{"t":"hello","peer_id":0,"transport":"wt"}\n{"t":"joined","peer_id":1}\n'),
                  done: false,
                });
              }
              return new Promise(() => {});
            },
          }),
        },
      };
    }

    close() {}
  }

  const coalRelay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/peer16/openbf-coal',
    wsUrl: null,
    ticket: 'wt2.coal.sig',
    profile: 'peer16',
    pingIntervalMs: 0,
    onControl: (m) => controls.push(m),
    WebTransportImpl: CoalescedWebTransport,
    WebSocketImpl: undefined,
  });
  expect(await coalRelay.connect()).toBe('wt');
  await Promise.resolve();
  expect(controls).toEqual([
    { t: 'hello', peer_id: 0, transport: 'wt' },
    { t: 'joined', peer_id: 1 },
  ]);
  coalRelay.close();

  // Aborting an in-flight WT connect via close() immediately closes the pending transport.
  const { MockWebTransport, instances: wtInstances } = makeMockWebTransportClass({ hang: true });
  const abortRelay = createArcadeRelay({
    wtUrl: 'https://relay.cozycommons.dev/wt/peer16/openbf-abort',
    wsUrl: null,
    ticket: 'wt2.abort.sig',
    timeoutMs: 5000,
    connectRetries: 0,
    WebTransportImpl: MockWebTransport,
    WebSocketImpl: undefined,
  });
  const pendingConnect = abortRelay.connect();
  await Promise.resolve();
  expect(wtInstances).toHaveLength(1);
  abortRelay.close();
  expect(wtInstances[0].closedCalls).toBeGreaterThanOrEqual(1);
  expect(await pendingConnect).toBeNull();

  // Blackholed WebSocket connect times out within wsTimeoutMs instead of hanging indefinitely.
  class HungWebSocket {
    constructor() {
      this.closedCalls = 0;
      this.listeners = new Map();
    }

    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(fn);
    }

    close() {
      this.closedCalls += 1;
    }
  }
  const hungRelay = createArcadeRelay({
    wtUrl: null,
    wsUrl: 'wss://relay.cozycommons.dev/ws/peer16/openbf-hung',
    ticket: 'wt2.hung.sig',
    wsTimeoutMs: 60,
    connectRetries: 0,
    WebTransportImpl: undefined,
    WebSocketImpl: HungWebSocket,
  });
  expect(await hungRelay.connect()).toBeNull();
});
