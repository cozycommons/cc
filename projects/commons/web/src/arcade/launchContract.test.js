import { expect, it } from 'vitest';
import { saveControls, withControls } from '../../../backend/arcade/bo1_web/controls.mjs';
import contract from '../../../backend/arcade/launch_contract.json';
import { buildBo1LaunchUrl } from './Bo1Lobby.jsx';
import { buildMw2LaunchUrl } from './Mw2Lobby.jsx';
import { buildMw3LaunchUrl } from './Mw3Lobby.jsx';
import { MOUSE_KEY, withMouse } from './mouse.js';

function fields(params, { required, optional }) {
  for (const key of required) expect(params.get(key), key).toBeTruthy();
  for (const key of params.keys()) expect([...required, ...optional]).toContain(key);
  expect(new Set(params.keys()).size).toBe(params.size);
  return Object.fromEntries(params);
}

function launch(address, schema) {
  const url = new URL(address);
  return {
    base: url.origin + url.pathname,
    query: fields(url.searchParams, schema.query),
    hash: fields(new URLSearchParams(url.hash.slice(1)), schema.hash),
  };
}

it.each(['haloMultiplayer', 'haloCoop'])('preserves the server launch when adding mouse settings to %s', key => {
  const schema = contract[key];
  const expected = launch(schema.example, schema);
  localStorage.setItem(MOUSE_KEY, JSON.stringify({ sensitivity: 2 }));
  try {
    const actual = launch(withMouse(schema.example, 'halo-ce'), schema);
    expect(actual).toEqual({ ...expected, query: { ...expected.query, cs_sens: '2' } });
  } finally {
    localStorage.removeItem(MOUSE_KEY);
  }
});

it('carries the MW3 room and relay through the MW2 bundle launch', () => {
  const session = { game: 'mw2', launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' };
  const room = {
    code: 'mw3-dome-abc123', is_host: true,
    settings: { map: 'mp_dome', mode: 'war', bots: 6, bot_skill: 'normal' },
    relay: { url: 'wss://play.example.test/arcade/relay/mw3-dome-abc123', ticket: 'or.ticket.sig' },
  };
  const build = () => launch(buildMw3LaunchUrl(session, room, 'Rex'), contract.mw3);
  expect(build()).toEqual(launch(contract.mw3.example, contract.mw3));
  room.is_host = false;
  const guest = build();
  expect(guest.hash.role).toBe('guest');
  expect(guest.query.bots).toBe('0');
  expect(guest.query).not.toHaveProperty('bot_skill');
});

it.each([
  ['bo1Zombies', 'zm', 2, { map: 'zombie_theater' }],
  ['bo1Multiplayer', 'mp', 4, { map: 'mp_nuked', gametype: 'tdm', bots: 6, bot_difficulty: 'normal' }],
])('launches %s with a ticketed relay and local split-screen', (key, mode, localPlayers, settings) => {
  const roomCode = mode + '-abc123';
  const options = {
    apiOrigin: 'https://api.example.test', roomCode, mode, settings, isHost: true, friends: mode === 'zm',
    wsUrl: 'wss://play.example.test/arcade/bo1/relay/' + roomCode + '?ticket=demo',
    players: localPlayers, localPlayers, name: 'Rex', profileToken: 'wp.tok',
    fridge: {
      token: 'demo', game_url: 'https://api.example.test/arcade/bo1/fridge/game/',
      update_url: 'https://api.example.test/arcade/bo1/fridge/update/',
    },
  };
  const schema = contract[key];
  const build = base => launch(buildBo1LaunchUrl(base, options), schema);
  expect(build('/arcade/bo1/web/')).toEqual(launch(schema.example, schema));
  options.localPlayers = 1;
  const external = build('https://play.example.test/arcade/bo1/web/');
  expect(external.query).not.toHaveProperty('local_players');
  expect(external.query).not.toHaveProperty('splitscreen');
  expect(external.hash).not.toHaveProperty('profile_token');
});

it.each([
  [{ isHost: false }, { match: 'join' }],
  [{ classes: true }, { match: 'classes' }],
  [{ prestige: { from: 2, rev: 7 } }, { match: 'prestige', from: '2', rev: '7' }],
])('keeps saved controls on BO1 multiplayer launches with %j', (options, expected) => {
  const address = buildBo1LaunchUrl('https://api.example.test/arcade/bo1/web/', {
    mode: 'mp', roomCode: 'mp-abc123', wsUrl: 'wss://play.example.test/arcade/bo1/relay/mp-abc123?ticket=demo',
    settings: { map: 'mp_nuked', gametype: 'tdm', bots: 6 }, ...options,
  });
  const saved = new Map();
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const controls = saveControls({ view: 95, invert: true }, storage);
  const { query } = launch(withControls(address, storage), contract.bo1Multiplayer);
  expect(query).toMatchObject(expected);
  expect(JSON.parse(query.controls)).toEqual(controls);
});

it('launches Xbox 360 TU6 MW2 with ticketed relay, split-screen, and fragment-only Fridge token', () => {
  const options = {
    apiOrigin: 'https://api.example.test',
    roomCode: 'mw2-abc123',
    wsUrl: 'wss://play.example.test/arcade/mw2/relay/mw2-abc123?ticket=demo',
    settings: { map: 'mp_rust', gametype: 'war', bots: 6, bot_difficulty: 'regular' },
    isHost: true,
    players: 2,
    localPlayers: 2,
    name: 'Rex',
    fridge: {
      token: 'demo',
      game_url: 'https://api.example.test/arcade/mw2/fridge/game/',
      update_url: 'https://api.example.test/arcade/mw2/fridge/update/',
    },
  };
  const built = buildMw2LaunchUrl('/arcade/mw2/web/', options);
  expect(launch(built, contract.mw2)).toEqual(launch(contract.mw2.example, contract.mw2));

  localStorage.setItem(MOUSE_KEY, JSON.stringify({ sensitivity: 2.5 }));
  try {
    const withSens = launch(withMouse(built, 'mw2'), contract.mw2);
    expect(withSens.query.cs_sens).toBe('2.5');
  } finally {
    localStorage.removeItem(MOUSE_KEY);
  }

  const guest = launch(
    buildMw2LaunchUrl('/arcade/mw2/web/', { ...options, isHost: false, localPlayers: 1, players: 2 }),
    contract.mw2,
  );
  expect(guest.query.match).toBe('join');
  expect(guest.query).not.toHaveProperty('local_players');
  expect(guest.query).not.toHaveProperty('splitscreen');
});
