import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {it, expect, vi} from 'vitest';

const source = readFileSync(resolve(process.cwd(), '../backend/arcade/frame.js'), 'utf8')
  .replace('__PARENT_ORIGINS__', JSON.stringify(['http://localhost:8080']));

async function launchWith(rooms, extra = {}) {
  document.body.innerHTML = '<div id="game"></div><p id="status"></p>';
  const player = document.createElement('div');
  const load = vi.fn(async () => {});
  player.ruffle = () => ({load});
  window.RufflePlayer = {sources: {local: {createPlayer: () => player}}};
  const append = vi.spyOn(document.head, 'append').mockImplementation(script => script.onload());
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  try {
    new Function(source)();
    window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8080', source: window, data: {
      type: 'arcade-launch', settings: {sound: false}, launch: {
        trusted: true, game: 'blocks-shell', shell_mode: 'battle', root: '/arcade/v/package', entry: 'shell.swf',
        origins: {}, callbacks: {}, session: 's', input: {targets: {}, keys: {}, buttons: {}},
        ...(rooms ? {rooms} : {}),
        ...extra,
      },
    }}));
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({type: 'arcade-input-ready'}, 'http://localhost:8080'));
    return {parameters: load.mock.calls[0][0].parameters, config: player.config};
  } finally {
    append.mockRestore();
    send.mockRestore();
    delete window.RufflePlayer;
  }
}

it('passes the rooms address, join code, challenge link and player to the movie', async () => {
  const code = 'abcdefghijkl.' + 'x'.repeat(24);
  const {parameters, config} = await launchWith({host: 'arcade-rooms.invalid', port: 443, game: 'battle',
    room: code, name: 'Alice B.', avatar: '7.gif'});
  expect(parameters).toMatchObject({roomsHost: 'arcade-rooms.invalid', roomsPort: '443', room: code,
    // The link opens the Commons page (the parent), not this frame's origin.
    roomsLink: 'http://localhost:8080/arcade?game=battle&room={code}', playerName: 'Alice B.', playerAvatar: '7.gif'});
  expect(config.socketProxy).toEqual([{host: 'arcade-rooms.invalid', port: 443,
    proxyUrl: new URL('/arcade/rooms/stream', location.href).href.replace(/^http/, 'ws')}]);
});

it('leaves out what the launch does not carry', async () => {
  const {parameters} = await launchWith({host: 'arcade-rooms.invalid', port: 443, avatar: '1.gif'});
  expect(parameters).toMatchObject({roomsHost: 'arcade-rooms.invalid', playerAvatar: '1.gif'});
  for (const name of ['room', 'roomsLink', 'playerName']) expect(parameters).not.toHaveProperty(name);
  const off = await launchWith(null);
  for (const name of ['roomsHost', 'roomsPort', 'room', 'roomsLink', 'playerName', 'playerAvatar']) {
    expect(off.parameters).not.toHaveProperty(name);
  }
  expect(off.config.socketProxy).toEqual([]);
  expect(off.parameters).not.toHaveProperty('stateUrl');
  const synced = await launchWith(null, {state_sync: true});
  expect(synced.parameters.stateUrl).toBe(new URL('/arcade/v/package/compat/state', location.href).href);
});
