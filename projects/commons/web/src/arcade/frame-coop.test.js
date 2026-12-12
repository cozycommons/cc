import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect, it, vi} from 'vitest';

const origin = 'https://commons.example.test';
const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify([origin]));

it('shares only the game canvas with its parent and releases Player 2 keys on disconnect', async () => {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  player.ruffle = () => ({load: async () => {}});
  const canvas = document.createElement('canvas');
  player.attachShadow({mode: 'open'}).append(canvas);
  const track = {stop: vi.fn()};
  canvas.captureStream = vi.fn(() => ({getTracks: () => [track], getVideoTracks: () => [track]}));
  const channel = {};
  const port = {postMessage: vi.fn(), close: vi.fn()};
  const keys = [];
  for (const type of ['keydown', 'keyup']) canvas.addEventListener(type, event => keys.push([type, event.code]));
  vi.stubGlobal('RufflePlayer', {newest: () => ({createPlayer: () => player})});
  vi.stubGlobal('RTCPeerConnection', class {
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
    channel.onclose();
    expect(keys).toEqual([['keydown', 'KeyW'], ['keyup', 'KeyW']]);
    expect(track.stop).toHaveBeenCalledOnce();
  } finally {
    send.mockRestore();
    vi.unstubAllGlobals();
  }
});
