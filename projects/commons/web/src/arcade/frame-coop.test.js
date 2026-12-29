import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';

const origin = 'https://commons.example.test';
const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify([origin]));

const registered = [];
const origAdd = window.addEventListener.bind(window);
window.addEventListener = (type, listener, options) => {
  registered.push([type, listener, options]);
  return origAdd(type, listener, options);
};

afterEach(() => {
  while (registered.length) {
    const [type, listener, options] = registered.pop();
    window.removeEventListener(type, listener, options);
  }
  vi.unstubAllGlobals();
});

it('shares only the game canvas with its parent and releases Player 2 keys on disconnect', async () => {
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
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin, source: window, data: {
      type: 'arcade-launch', settings: {}, launch: {
        game: 'boxhead-2play', coop: true, origins: {}, input: {targets: {}, keys: {}, buttons: {}},
      },
    }}));
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({type: 'arcade-input-ready'}, origin));
    host('https://other.example.test');
    expect(canvas.captureStream).not.toHaveBeenCalled();
    host(origin);
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({type: 'offer', sdp: 'test'}));
    for (const code of ['KeyW', 'KeyW', 'Escape', 'ArrowLeft']) {
      channel.onmessage({data: JSON.stringify({code, down: true})});
    }
    // A short drop lets go of the keys, then the room carries on.
    vi.useFakeTimers();
    peer.connectionState = 'disconnected';
    peer.onconnectionstatechange();
    expect(keys).toEqual([['keydown', 'KeyW'], ['keyup', 'KeyW']]);
    vi.advanceTimersByTime(4000);
    peer.connectionState = 'connected';
    peer.onconnectionstatechange();
    vi.advanceTimersByTime(10000);
    expect(track.stop).not.toHaveBeenCalled();
    channel.onmessage({data: JSON.stringify({code: 'KeyA', down: true})});
    channel.onclose();
    expect(keys.slice(2)).toEqual([['keydown', 'KeyA'], ['keyup', 'KeyA']]);
    expect(track.stop).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    send.mockRestore();
    vi.unstubAllGlobals();
  }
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
