import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createElement} from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {CoopGuest, CoopHost} from './CoopRoom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';

const origin = 'https://commons.example.test';
const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify([origin]));

const listeners = [];
beforeEach(() => {
  for (const target of [window, document]) {
    const add = target.addEventListener;
    vi.spyOn(target, 'addEventListener').mockImplementation((...args) => {
      listeners.push(() => target.removeEventListener(...args));
      add.apply(target, args);
    });
  }
});

afterEach(() => {
  cleanup();
  for (const remove of listeners.splice(0)) remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('matches every co-op frame message to the real parent sender', async () => {
  vi.stubGlobal('MessageChannel', class {
    port1 = {postMessage: vi.fn(), close: vi.fn()};
    port2 = {};
  });
  const postMessage = vi.fn();
  const player = {current: {contentWindow: {postMessage}}};
  const request = async () => ({messages: [], next: 0});
  await act(async () => { render(createElement(CoopHost, {room: 'contract', player, origin, request})); });
  const handled = new Set(source.match(/arcade-coop-[a-z-]+/g));
  expect(handled.size).toBeGreaterThan(0);
  expect(new Set(postMessage.mock.calls.map(([data]) => data.type))).toEqual(handled);
});

async function startHost(script = source) {
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.ruffle = () => ({load: async () => {}});
  const canvas = document.createElement('canvas');
  player.attachShadow({mode: 'open'}).append(canvas);
  const track = {stop: vi.fn()};
  canvas.captureStream = vi.fn(() => ({getTracks: () => [track], getVideoTracks: () => [track]}));
  const channel = {};
  let peer;
  const port = {postMessage: vi.fn(), close: vi.fn()};
  const keys = [];
  for (const type of ['keydown', 'keyup']) canvas.addEventListener(type, event => keys.push([type, event.code]));
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => player})});
  vi.stubGlobal('RTCPeerConnection', class {
    constructor() {peer = this;}
    addTrack() {}
    createDataChannel() {return channel;}
    async createOffer() {return {type: 'offer', sdp: 'test'};}
    async setLocalDescription(offer) {this.localDescription = offer; this.onicecandidate({candidate: null});}
    close() {}
  });
  vi.stubGlobal('fetch', vi.fn());
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const host = from => window.dispatchEvent(new MessageEvent('message', {
    origin: from, source: window, data: {type: 'arcade-coop-host'}, ports: [port],
  }));
  new Function(script)();
  window.dispatchEvent(new MessageEvent('message', {origin, source: window, data: {
    type: 'arcade-launch', settings: {}, launch: {
      game: 'boxhead-2play', coop: true, origins: {}, input: {targets: {}, keys: {}, buttons: {}},
    },
  }}));
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledWith({type: 'arcade-input-ready'}, origin);
  host('https://other.example.test');
  expect(canvas.captureStream).not.toHaveBeenCalled();
  host(origin);
  await vi.advanceTimersByTimeAsync(0);
  expect(port.postMessage).toHaveBeenCalledWith({type: 'offer', sdp: 'test'});
  const receive = packet => channel.onmessage({data: JSON.stringify(packet)});
  return {receive, peer, keys, channel, track, canvas};
}

it('shares only the game canvas with its parent and releases Player 2 keys on disconnect', async () => {
  const {receive, peer, keys, channel, track} = await startHost();
  for (const code of ['KeyW', 'KeyW', 'Escape', 'ArrowLeft']) receive({code, down: true});
  // A short drop lets go of the keys, then the room carries on.
  peer.connectionState = 'disconnected';
  peer.onconnectionstatechange();
  expect(keys).toEqual([['keydown', 'KeyW'], ['keyup', 'KeyW']]);
  receive({code: 'Space', down: true, seq: 1, held: ['Space']});
  vi.advanceTimersByTime(4000);
  peer.connectionState = 'connected';
  peer.onconnectionstatechange();
  vi.advanceTimersByTime(10000);
  expect(track.stop).not.toHaveBeenCalled();
  receive({code: 'KeyA', down: false, tap: true, held: [], seq: 2});
  channel.onclose();
  receive({held: ['KeyE'], seq: 3});
  vi.advanceTimersByTime(48);
  expect(keys.slice(2)).toEqual([['keydown', 'KeyA'], ['keyup', 'KeyA']]);
  expect(track.stop).toHaveBeenCalledOnce();
});

it('keeps a shared key down until the last local pad or remote source releases it', async () => {
  const pads = [0, 1].map(index => ({index, connected: true, axes: [], buttons: [{pressed: false}]}));
  let tick;
  vi.stubGlobal('navigator', {...navigator, getGamepads: () => pads});
  vi.stubGlobal('requestAnimationFrame', callback => { tick = callback; return 1; });
  const {receive, keys, channel} = await startHost();
  const pad = down => { pads[1].buttons[0].pressed = down; tick(); };
  const down = ['keydown', 'Space'];
  const up = ['keyup', 'Space'];
  pad(true);
  receive({code: 'Space', down: true, held: ['Space'], seq: 1});
  pad(false);
  vi.advanceTimersByTime(48);
  expect(keys).toEqual([down]);
  pad(true);
  channel.onclose();
  expect(keys).toEqual([down]);
  pad(false);
  expect(keys.splice(0)).toEqual([down, up]);

  pad(true);
  pad(false);
  vi.advanceTimersByTime(47);
  expect(keys).toEqual([down]);
  vi.advanceTimersByTime(1);
  expect(keys.splice(0)).toEqual([down, up]);

  pad(true);
  pads[1].connected = false;
  window.dispatchEvent(Object.assign(new Event('gamepaddisconnected'), {gamepad: pads[1]}));
  expect(keys).toEqual([down, up]);
  tick();
  vi.advanceTimersByTime(48);
  expect(keys).toEqual([down, up]);
});

it.each(['blur', 'arcade-controls'])('releases only the local P2 hold on host %s', async change => {
  // As in frame-keyboard, only detail 1 simulates a trusted key in jsdom.
  const {keys, receive, canvas} = await startHost(source.replace(
    'if (!event.isTrusted) return;', 'if (!event.isTrusted && event.detail !== 1) return;',
  ));
  const key = type => canvas.dispatchEvent(new KeyboardEvent(type, {
    code: 'KeyW', key: 'w', keyCode: 87, detail: 1, bubbles: true, composed: true, cancelable: true,
  }));
  key('keydown');
  receive({held: ['KeyW'], seq: 2});
  vi.advanceTimersByTime(48);
  receive({held: [], seq: 3});
  expect(keys).toEqual([['keydown', 'KeyW']]);
  receive({held: ['KeyW'], seq: 4});
  receive({held: [], seq: 3});
  if (change === 'blur') window.dispatchEvent(new Event('blur'));
  else window.dispatchEvent(new MessageEvent('message', {
    origin, source: window, data: {type: 'arcade-controls', keys: {}, buttons: {}},
  }));
  vi.advanceTimersByTime(1000);
  expect(keys).toEqual([['keydown', 'KeyW']]);
  // No local keyup arrives after focus leaves. Only the guest can still hold W.
  receive({held: [], seq: 5});
  expect(keys).toEqual([['keydown', 'KeyW'], ['keyup', 'KeyW']]);
});

it('flushes pending taps and held keys on host hide without accepting hidden input', async () => {
  const {receive, keys} = await startHost();
  receive({code: 'KeyQ', down: false, tap: true, held: [], seq: 2});
  receive({held: ['KeyE', 'Escape'], seq: 3});
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(keys.splice(0)).toEqual([['keydown', 'KeyQ'], ['keydown', 'KeyE'], ['keyup', 'KeyQ'], ['keyup', 'KeyE']]);
  receive({held: ['Space'], seq: 4});
  hidden.mockRestore();
  vi.advanceTimersByTime(48);
  expect(keys).toEqual([]);
});

it('passes ICE servers, taps Ruffle audio once without doubling host output, and closes old tracks on retry', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const canvas = document.createElement('canvas');
  const videoTracks = [];
  canvas.captureStream = vi.fn(() => {
    const track = {kind: 'video', stop: vi.fn()};
    videoTracks.push(track);
    return {getTracks: () => [track], getVideoTracks: () => [track]};
  });

  // Minimal Web Audio graph double that records every connection edge.
  const edges = [];
  class FakeAudioNode {
    constructor(context, name) { this.context = context; this.name = name; }
    connect(target) { edges.push({from: this, to: target}); return target; }
    disconnect(target) {
      for (let i = edges.length - 1; i >= 0; i--) {
        if (edges[i].from === this && (!target || edges[i].to === target)) edges.splice(i, 1);
      }
    }
  }
  const audioTracks = [];
  let ruffleCtx = null;
  let ruffleMaster = null;
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.destination = new FakeAudioNode(this, 'destination');
    }
    createGain() { return new FakeAudioNode(this, 'gain'); }
    createMediaStreamDestination() {
      const node = new FakeAudioNode(this, 'media-dest');
      const track = {kind: 'audio', stop: vi.fn()};
      audioTracks.push(track);
      node.stream = {getTracks: () => [track], getAudioTracks: () => [track]};
      return node;
    }
  }

  const player = document.createElement('div');
  player.attachShadow({mode: 'open'}).append(canvas);
  player.ruffle = () => ({
    load: async () => {
      // Simulate Ruffle creating its AudioContext and wiring its master output to destination.
      ruffleCtx = new window.AudioContext();
      ruffleMaster = ruffleCtx.createGain();
      ruffleMaster.connect(ruffleCtx.destination);
    },
  });

  const peers = [];
  class FakePeerConnection {
    constructor(config) {
      this.config = config;
      this.tracks = [];
      this.close = vi.fn();
      this.channel = {};
      peers.push(this);
    }
    addTrack(track, stream) { this.tracks.push({track, stream}); }
    createDataChannel() { return this.channel; }
    async createOffer() { return {type: 'offer', sdp: 'offer-' + peers.length}; }
    async setLocalDescription(offer) { this.localDescription = offer; this.onicecandidate({candidate: null}); }
  }

  vi.stubGlobal('AudioNode', FakeAudioNode);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => player})});
  vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
  vi.stubGlobal('fetch', vi.fn());
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});

  const ice1 = [{urls: ['stun:stun.cloudflare.com:3478']}];
  const ice2 = [{urls: ['stun:stun.cloudflare.com:3478']}, {urls: ['turn:turn.example.test:3478'], username: 'u', credential: 'c'}];
  const port1 = {postMessage: vi.fn(), close: vi.fn()};
  const port2 = {postMessage: vi.fn(), close: vi.fn()};

  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin, source: window, data: {
      type: 'arcade-launch', settings: {sound: true}, launch: {
        game: 'boxhead-2play', coop: true, origins: {}, input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({type: 'arcade-input-ready'}, origin));

    // Host speakers received Ruffle's master node exactly once — tap bus must never connect to destination.
    const toSpeaker = () => edges.filter(e => e.to === ruffleCtx.destination);
    expect(toSpeaker()).toHaveLength(1);
    expect(toSpeaker()[0].from).toBe(ruffleMaster);

    // Start first co-op host session.
    window.dispatchEvent(new MessageEvent('message', {
      origin, source: window, data: {type: 'arcade-coop-host', iceServers: ice1}, ports: [port1],
    }));
    await vi.waitFor(() => expect(port1.postMessage).toHaveBeenCalledWith({type: 'offer', sdp: 'offer-1'}));

    expect(peers).toHaveLength(1);
    expect(peers[0].config).toEqual({iceServers: ice1});
    expect(peers[0].tracks.map(t => t.track.kind)).toEqual(['video', 'audio']);
    expect(peers[0].tracks[0].stream).toBe(peers[0].tracks[1].stream);
    expect(toSpeaker()).toHaveLength(1);

    // Retry with a new port and fresh ICE config: old peer and tracks must close before the new ones start.
    window.dispatchEvent(new MessageEvent('message', {
      origin, source: window, data: {type: 'arcade-coop-host', iceServers: ice2}, ports: [port2],
    }));
    await vi.waitFor(() => expect(port2.postMessage).toHaveBeenCalledWith({type: 'offer', sdp: 'offer-2'}));

    expect(peers[0].close).toHaveBeenCalledOnce();
    expect(videoTracks[0].stop).toHaveBeenCalledOnce();
    expect(audioTracks[0].stop).toHaveBeenCalledOnce();
    expect(port1.close).toHaveBeenCalledOnce();
    expect(peers[1].config).toEqual({iceServers: ice2});
    expect(peers[1].tracks.map(t => t.track.kind)).toEqual(['video', 'audio']);
    expect(toSpeaker()).toHaveLength(1);
  } finally {
    send.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('trickles ICE immediately, uses an unordered input channel with seq/tap-latch, caps HiDPI video, and reports ice-failed', async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.ruffle = () => ({load: async () => {}});
  const canvas = document.createElement('canvas');
  canvas.width = 2560;
  canvas.height = 1440;
  player.attachShadow({mode: 'open'}).append(canvas);
  const track = {kind: 'video', stop: vi.fn()};
  canvas.captureStream = vi.fn(() => ({getTracks: () => [track], getVideoTracks: () => [track]}));

  let peer;
  let dataChannelArgs = null;
  const channel = {};
  const addedCandidates = [];
  const senderParams = [];
  const videoSender = {
    getParameters: vi.fn(() => ({encodings: [{}], degradationPreference: 'balanced'})),
    setParameters: vi.fn(async params => { senderParams.push(structuredClone(params)); }),
  };
  const port = {postMessage: vi.fn(), close: vi.fn()};
  const keys = [];
  for (const type of ['keydown', 'keyup']) canvas.addEventListener(type, event => keys.push([type, event.code]));

  vi.stubGlobal('devicePixelRatio', 2);
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => player})});
  vi.stubGlobal('RTCPeerConnection', class {
    constructor() { peer = this; }
    addTrack(t) { return t.kind === 'video' ? videoSender : null; }
    createDataChannel(label, opts) { dataChannelArgs = {label, opts}; return channel; }
    async createOffer() { return {type: 'offer', sdp: 'trickle-offer'}; }
    // Note: does NOT emit onicecandidate({candidate: null}) synchronously — simulates slow ICE gathering!
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(desc) { this.remoteDescription = desc; }
    async addIceCandidate(c) { addedCandidates.push(c); }
    close() {}
  });
  vi.stubGlobal('fetch', vi.fn());
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});

  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin, source: window, data: {
      type: 'arcade-launch', settings: {}, launch: {
        game: 'boxhead-2play', coop: true, origins: {}, input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({type: 'arcade-input-ready'}, origin));

    window.dispatchEvent(new MessageEvent('message', {
      origin, source: window, data: {type: 'arcade-coop-host'}, ports: [port],
    }));
    await vi.advanceTimersByTimeAsync(0);

    // 1. Trickle ICE: offer sent immediately without waiting 5s for null candidate.
    expect(port.postMessage).toHaveBeenCalledWith({type: 'offer', sdp: 'trickle-offer'});
    // Local candidate is trickled out to parent.
    peer.onicecandidate({candidate: {toJSON: () => ({candidate: 'cand-host-1', sdpMid: '0'})}});
    expect(port.postMessage).toHaveBeenCalledWith({
      type: 'ice',
      candidate: {candidate: 'cand-host-1', sdpMid: '0'},
    });
    // Remote candidate arriving before answer is buffered until setRemoteDescription resolves.
    port.onmessage({data: {type: 'ice', candidate: {candidate: 'cand-guest-1', sdpMid: '0'}}});
    expect(addedCandidates).toEqual([]);
    port.onmessage({data: {type: 'answer', sdp: 'trickle-answer'}});
    await vi.advanceTimersByTimeAsync(0);
    expect(addedCandidates).toEqual([{candidate: 'cand-guest-1', sdpMid: '0'}]);

    // 2. Unordered, unreliable data channel for zero HoL blocking.
    expect(dataChannelArgs).toEqual({label: 'player2', opts: {ordered: false, maxRetransmits: 0}});

    // 3. HiDPI captureStream(30) + sender encoding caps.
    expect(canvas.captureStream).toHaveBeenCalledWith(30);
    expect(senderParams).toHaveLength(1);
    expect(senderParams[0].encodings[0].maxFramerate).toBe(30);
    expect(senderParams[0].encodings[0].maxBitrate).toBeLessThanOrEqual(2_500_000);
    expect(senderParams[0].encodings[0].scaleResolutionDownBy).toBeGreaterThanOrEqual(2);

    // 4. P2 short-tap latch (<48 ms) + unordered seq drop.
    channel.onmessage({data: JSON.stringify({code: 'Space', down: true, held: ['Space'], seq: 2})});
    expect(keys).toEqual([['keydown', 'Space']]);
    // Stale out-of-order seq=1 must be ignored.
    channel.onmessage({data: JSON.stringify({code: 'KeyW', down: true, held: ['KeyW'], seq: 1})});
    expect(keys).toEqual([['keydown', 'Space']]);
    // Release Space after only 10ms -> latched until 48ms elapses.
    vi.advanceTimersByTime(10);
    channel.onmessage({data: JSON.stringify({code: 'Space', down: false, held: [], seq: 3})});
    expect(keys).toEqual([['keydown', 'Space']]);
    vi.advanceTimersByTime(37);
    expect(keys).toEqual([['keydown', 'Space']]);
    vi.advanceTimersByTime(2);
    expect(keys).toEqual([['keydown', 'Space'], ['keyup', 'Space']]);

    // 5. ICE failure reports actionable reason 'ice-failed'.
    peer.iceConnectionState = 'failed';
    peer.oniceconnectionstatechange();
    expect(port.postMessage).toHaveBeenCalledWith({type: 'closed', reason: 'ice-failed'});
  } finally {
    vi.useRealTimers();
    send.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('delivers real guest input to the served frame through loss, reordering and disconnect', async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.ruffle = () => ({load: async () => {}});
  const canvas = document.createElement('canvas');
  player.attachShadow({mode: 'open'}).append(canvas);
  canvas.captureStream = () => ({getTracks: () => [], getVideoTracks: () => []});
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => player})});
  vi.stubGlobal('fetch', vi.fn());
  const events = [];
  for (const type of ['keydown', 'keyup']) canvas.addEventListener(type, e => events.push([type, e.code]));

  const hostChannel = {};
  const packets = [];
  const guestChannel = {readyState: 'open', send: data => packets.push(data)};
  const deliver = (data = packets.shift()) => hostChannel.onmessage({data});
  let guest;
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return hostChannel; }
    async createOffer() { return {type: 'offer', sdp: 'host-sdp'}; }
    async createAnswer() { return {type: 'answer', sdp: 'guest-sdp'}; }
    async setLocalDescription(desc) { this.localDescription = desc; }
    async setRemoteDescription(desc) {
      if (desc.type === 'offer' && desc.sdp === 'host-sdp') guest = this;
      if (desc.type === 'answer' && desc.sdp === 'guest-sdp') {
        guest.ondatachannel({channel: guestChannel});
        guestChannel.onopen();
        hostChannel.onopen();
      }
    }
    close() { if (this === guest) hostChannel.onclose(); }
  });

  let offer;
  const port = {
    postMessage(data) { if (data.type === 'offer') offer = data; },
    close: vi.fn(),
  };
  const request = async (_path, method, body) => {
    if (method !== 'POST') return {messages: [{kind: 'offer', payload: offer}], next: 1};
    port.onmessage({data: {type: body.kind, ...body.payload}});
    return {seq: 2};
  };
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin, source: window, data: {
      type: 'arcade-launch', settings: {}, launch: {
        game: 'boxhead-2play', coop: true, origins: {}, input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new MessageEvent('message', {
      origin, source: window, data: {type: 'arcade-coop-host'}, ports: [port],
    }));
    await vi.advanceTimersByTimeAsync(0);
    render(createElement(CoopGuest, {room: 'loopback', request}));
    await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Join as Player 2'})); });
    expect(screen.getByRole('status')).toHaveTextContent('Connected as Player 2');
    const video = screen.getByLabelText('Player 2 game');

    fireEvent.keyDown(video, {code: 'ArrowUp'});
    deliver();
    expect(events).toEqual([['keydown', 'KeyW']]);
    vi.advanceTimersByTime(10);
    fireEvent.keyUp(video, {code: 'ArrowUp'});
    deliver();
    vi.advanceTimersByTime(37);
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(events.splice(0)).toEqual([['keydown', 'KeyW'], ['keyup', 'KeyW']]);

    fireEvent.keyDown(video, {code: 'Space'});
    const lateDown = packets.shift();
    fireEvent.keyUp(video, {code: 'Space'});
    deliver();
    expect(events).toEqual([['keydown', 'Space']]);
    vi.advanceTimersByTime(48);
    deliver(lateDown);
    expect(events.splice(0)).toEqual([['keydown', 'Space'], ['keyup', 'Space']]);

    fireEvent.keyDown(video, {code: 'KeyD'});
    packets.shift();
    vi.advanceTimersByTime(60);
    deliver();
    expect(events.splice(0)).toEqual([['keydown', 'KeyD']]);
    fireEvent.keyUp(video, {code: 'KeyD'});
    packets.shift();
    vi.advanceTimersByTime(60);
    deliver();
    expect(events.splice(0)).toEqual([['keyup', 'KeyD']]);

    fireEvent.keyDown(video, {code: 'KeyA'});
    deliver();
    fireEvent.click(screen.getByRole('button', {name: 'Leave room'}));
    expect(events).toEqual([['keydown', 'KeyA'], ['keyup', 'KeyA']]);
    expect(port.close).toHaveBeenCalledOnce();
  } finally {
    send.mockRestore();
  }
});
