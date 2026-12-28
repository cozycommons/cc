import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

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

describe('with a rooms Worker', () => {
  const rooms = {host: 'arcade-rooms.invalid', port: 443};
  const stream = 'wss://rooms.example.test/v1/rooms/stream';
  const local = new URL('/arcade/rooms/stream', location.href).href.replace(/^http/, 'ws');
  const opened = [];
  let timers;
  let fetched; // The frame puts its own fetch around this one.
  const listening = [];

  beforeEach(() => {
    opened.length = 0;
    vi.stubGlobal('WebSocket', class { constructor(...args) { opened.push(args); } });
    fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    timers = [];
    // Every frame of this file shares one page, so each test takes its own listeners away.
    for (const target of [window, document]) {
      const add = target.addEventListener;
      vi.spyOn(target, 'addEventListener').mockImplementation((...args) => {
        listening.push(() => target.removeEventListener(...args));
        add.apply(target, args);
      });
    }
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => { timers.length = 0; });
    // Holds back only the ticket timers, which are the ones of a minute or more.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((run, wait, ...args) => {
      if (wait < 60_000) return real(run, wait, ...args);
      timers.push({run, wait});
      return 0;
    });
  });
  afterEach(() => {
    for (const stop of listening.splice(0)) stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const answer = (status, body = {}) => new Response(JSON.stringify(body), {status});
  const proxyOf = ({config}) => config.socketProxy[0].proxyUrl;

  it('sends the movie there with its ticket, and never without one', async () => {
    const launched = await launchWith(rooms, {roomsStreamUrl: stream, roomsTicket: 'rt1.a.b'});
    expect(launched.config.socketProxy).toEqual([{...rooms, proxyUrl: `${stream}?ticket=rt1.a.b`}]);
    expect(launched.parameters).toMatchObject({roomsHost: 'arcade-rooms.invalid', sessionId: 's'});
    expect(JSON.stringify(launched.parameters)).not.toContain('rt1.');
    expect(timers.map(({wait}) => wait)).toEqual([600_000]);
  });

  it('keeps the local stream when the launch does not name both', async () => {
    const plain = window.WebSocket;
    for (const extra of [{}, {roomsStreamUrl: stream}, {roomsTicket: 'rt1.a.b'}]) expect(proxyOf(await launchWith(rooms, extra))).toBe(local);
    expect((await launchWith(null, {roomsStreamUrl: stream, roomsTicket: 'rt1.a.b'})).config.socketProxy).toEqual([]);
    expect(timers).toEqual([]);
    expect(window.WebSocket).toBe(plain);
  });

  it('opens a socket with the newest ticket, and touches no other socket', async () => {
    const proxy = proxyOf(await launchWith(rooms, {roomsStreamUrl: stream, roomsTicket: 'rt1.old.x'}));
    new window.WebSocket(proxy, ['binary']);
    fetched.mockResolvedValueOnce(answer(200, {ticket: 'rt1.new.y'}));
    await timers.shift().run();
    expect(fetched).toHaveBeenCalledWith('/arcade/rooms/ticket', expect.objectContaining({method: 'POST', credentials: 'omit', body: '{"session":"s"}'}));
    new window.WebSocket(proxy);
    for (const other of ['wss://rooms.example.test/v1/rooms/stream-other', 'wss://elsewhere.test/x?ticket=1']) new window.WebSocket(other);
    expect(opened).toEqual([
      [`${stream}?ticket=rt1.old.x`, ['binary']], [`${stream}?ticket=rt1.new.y`],
      ['wss://rooms.example.test/v1/rooms/stream-other'], ['wss://elsewhere.test/x?ticket=1'],
    ]);
    expect(timers.map(({wait}) => wait)).toEqual([600_000]);
  });

  it('names the version of its package, so its session still opens after a release', async () => {
    const version = 'a'.repeat(64);
    await launchWith(rooms, {roomsStreamUrl: stream, roomsTicket: 'rt1.a.b', version});
    fetched.mockResolvedValueOnce(answer(200, {ticket: 'rt1.new.y'}));
    await timers.shift().run();
    expect(JSON.parse(fetched.mock.calls[0][1].body)).toEqual({session: 's', version});
  });

  it('asks at once when a page wakes or comes back online with an old ticket, and only then', async () => {
    const proxy = proxyOf(await launchWith(rooms, {roomsStreamUrl: stream, roomsTicket: 'rt1.old.x'}));
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const wake = () => document.dispatchEvent(new Event('visibilitychange'));
    const settled = () => new Promise(resolve => { setTimeout(resolve, 5); });
    wake();
    window.dispatchEvent(new Event('online'));
    expect(fetched).not.toHaveBeenCalled();

    now += 31 * 60_000;
    seen.mockReturnValue('hidden');
    wake();
    expect(fetched).not.toHaveBeenCalled();
    seen.mockReturnValue('visible');
    // Still offline as it wakes. Both events at once ask once.
    fetched.mockRejectedValueOnce(new TypeError('offline'));
    wake();
    window.dispatchEvent(new Event('online'));
    await settled();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(timers.map(({wait}) => wait)).toEqual([60_000]);

    fetched.mockResolvedValueOnce(answer(200, {ticket: 'rt1.new.y'}));
    window.dispatchEvent(new Event('online'));
    await settled();
    expect(timers.map(({wait}) => wait)).toEqual([600_000]);
    new window.WebSocket(proxy);
    expect(opened).toEqual([[`${stream}?ticket=rt1.new.y`]]);

    now += 31 * 60_000;
    fetched.mockResolvedValueOnce(answer(401));
    wake();
    await settled();
    wake();
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it('keeps the ticket it has and tries again soon when a refresh fails, until the launch is over', async () => {
    const proxy = proxyOf(await launchWith(rooms, {roomsStreamUrl: stream, roomsTicket: 'rt1.a.b'}));
    const answers = [() => { throw new TypeError('offline'); }, () => answer(503), () => answer(200, {mode: 'local'})];
    for (const next of answers) {
      fetched.mockImplementationOnce(async () => next());
      await timers.shift().run();
      expect(timers.map(({wait}) => wait)).toEqual([60_000]);
    }
    new window.WebSocket(proxy);
    expect(opened).toEqual([[`${stream}?ticket=rt1.a.b`]]);
    fetched.mockResolvedValueOnce(answer(401));
    await timers.shift().run();
    expect(timers).toEqual([]);
  });
});
