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

it('passes the rooms address, join code and challenge link to the movie', async () => {
  const code = 'abcdefghijkl.' + 'x'.repeat(24);
  const {parameters, config} = await launchWith({host: 'arcade-rooms.invalid', port: 443, game: 'battle', room: code},
    {player: {name: 'Alice B.', avatar: '7.gif', rank: 3, half_stars: 5}});
  expect(parameters).toMatchObject({roomsHost: 'arcade-rooms.invalid', roomsPort: '443', room: code,
    // The link opens the Commons page (the parent), not this frame's origin.
    roomsLink: 'http://localhost:8080/arcade?game=battle&room={code}', playerName: 'Alice B.', playerAvatar: '7.gif',
    playerRank: '3', playerHalfStars: '5'});
  expect(parameters).not.toHaveProperty('roomRejoin');
  expect(config.socketProxy).toEqual([{host: 'arcade-rooms.invalid', port: 443,
    proxyUrl: new URL('/arcade/rooms/stream', location.href).href.replace(/^http/, 'ws')}]);
});

it('marks a held-seat relaunch as a rejoin only when it carries a join code', async () => {
  const code = 'abcdefghijkl.' + 'x'.repeat(24);
  const rejoin = await launchWith({host: 'arcade-rooms.invalid', port: 443, room: code, rejoin: true});
  expect(rejoin.parameters).toMatchObject({room: code, roomRejoin: '1'});
  const bare = await launchWith({host: 'arcade-rooms.invalid', port: 443, rejoin: true});
  expect(bare.parameters).not.toHaveProperty('roomRejoin');
});

it('passes the player whether or not rooms are on, and leaves out what the launch does not carry', async () => {
  const off = await launchWith(null, {player: {name: 'Alice B.', avatar: '1.gif', rank: 2, half_stars: 0}});
  expect(off.parameters).toMatchObject({playerName: 'Alice B.', playerAvatar: '1.gif', playerRank: '2', playerHalfStars: '0'});
  for (const name of ['roomsHost', 'roomsPort', 'room', 'roomsLink', 'roomRejoin']) {
    expect(off.parameters).not.toHaveProperty(name);
  }
  expect(off.config.socketProxy).toEqual([]);
  expect(off.parameters).not.toHaveProperty('stateUrl');
  const partial = await launchWith({host: 'arcade-rooms.invalid', port: 443}, {player: {avatar: '1.gif', rank: '9', half_stars: '4'}});
  expect(partial.parameters).toMatchObject({roomsHost: 'arcade-rooms.invalid', playerAvatar: '1.gif'});
  for (const name of ['room', 'roomsLink', 'playerName', 'playerRank', 'playerHalfStars']) expect(partial.parameters).not.toHaveProperty(name);
  const guest = await launchWith(null);
  for (const name of ['playerName', 'playerAvatar', 'playerRank', 'playerHalfStars']) expect(guest.parameters).not.toHaveProperty(name);
  const synced = await launchWith(null, {state_sync: true});
  expect(synced.parameters.stateUrl).toBe(new URL('/arcade/v/package/compat/state', location.href).href);
});

it('plays on when the shared frame monitor cannot load', async () => {
  const {parameters} = await launchWith(null, {reports: {root: '/arcade/w/wl.gone/', token: 'wp.x'}});
  expect(parameters.sessionId).toBe('s');
  await new Promise(resolve => { setTimeout(resolve, 20); });
});
