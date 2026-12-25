import React from 'react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const session = {user: {id: 'u-1'}, access_token: 'jwt'};
const supabase = {auth: {getSession: async () => ({data: {session}})}};
vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase})}));
vi.mock('./useArcadeSession.js', () => ({useArcadeSession: () => session}));
vi.mock('../api', () => ({getUrl: () => 'https://api.example.test'}));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => ({status: 'signed-in', user: {id: 'u-1'}, profile: {user_id: 'u-1', display_name: 'Ann', username: 'ann'}}),
  signInToCommons: vi.fn(), signOutOfCommons: vi.fn(),
}));

import ArcadeProfile from './ArcadeProfile.jsx';
import {getCached} from './profile/profileCache.js';

const game = (id, name, extra) => ({
  id, game: id === 'bo1-zm' ? 'bo1' : id, name, matches: 0, won: 0, lost: 0, drawn: 0, kills: null, deaths: null, seconds: 0,
  best_score: null, best_kills: null, bests: {}, last_played_at: null, rank: null, ...extra,
});
const match = (id, ended_at, extra) => ({
  id, game: 'bo1', mode: 'zclassic', map: 'zombie_theater', started_at: ended_at, ended_at, result: null, score: null, kills: null, deaths: null,
  extras: {}, title: 'bo1-zm', name: 'Black Ops Zombies', map_label: 'Kino der Toten', mode_label: 'Zombies', ...extra,
});
const GAMES = [game('bo1-zm', 'Black Ops Zombies'), game('bo1', 'Black Ops Multiplayer'), game('mw2', 'Modern Warfare 3'), game('halo-ce', 'Halo: Combat Evolved'), game('openbf', 'Star Wars: Battlefront')];
const NOTHING = {name: 'Ann', avatar: '1.gif', games: GAMES, recent: [], tetris: {standings: {}, runs: []}};

let player;
let peer;
let roster;
let saves;
let status;
function open(path = '/arcade/profile') {
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    const endpoint = String(url).replace('https://api.example.test/arcade/', '');
    if (endpoint === 'player') return status === 200 ? Response.json(player) : Response.json({detail: 'Arcade is restarting.'}, {status});
    if (endpoint === 'players') return Response.json({players: roster});
    if (endpoint.startsWith('players/')) return peer ? Response.json(peer) : Response.json({detail: 'Player not found.'}, {status: 404});
    if (endpoint === 'profile/name') {
      const {nickname} = JSON.parse(options.body);
      return nickname === 'Taken' ? Response.json({detail: 'Someone else already goes by that name. Try another one.'}, {status: 409})
        : Response.json({nickname, name: nickname || 'Ann'});
    }
    if (endpoint === 'profile/card') {
      const body = JSON.parse(options.body);
      return Response.json({card: {...player.card, ...body}, avatar: body.avatar || player.avatar});
    }
    if (endpoint === 'package') return Response.json({installed: true, games: [], covers: {}});
    if (endpoint.startsWith('web-profiles/')) return Response.json({rev: 1, files: saves[endpoint.slice(13)] || {}});
    return Response.json({covers: {}});
  }));
  return render(<MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/arcade/profile" element={<ArcadeProfile />} />
      <Route path="/arcade/profile/:handle" element={<ArcadeProfile />} />
    </Routes>
  </MemoryRouter>);
}

const stage = () => within(screen.getByRole('tabpanel'));
const stats = () => Object.fromEntries(stage().getAllByRole('term').map(term => [term.textContent, term.nextElementSibling.textContent]));

describe('Arcade profile', () => {
  beforeEach(() => {localStorage.clear(); player = NOTHING; peer = null; roster = []; saves = {}; status = 200;});

  it('shows a level and bests for each game in the interactive deck, and lists the rest', async () => {
    player = {...NOTHING, games: [
      game('bo1-zm', 'Black Ops Zombies', {matches: 3, kills: 1204, deaths: 4, best_kills: 611, bests: {round: 14, points: 90000}, rank: {xp: 600, level: 2, fraction: 0.1, left: 900}}),
      ...GAMES.slice(1, 3),
      game('halo-ce', 'Halo: Combat Evolved', {matches: 2, won: 1, lost: 1, best_score: 25, rank: {xp: 250, level: 1, fraction: 0.5, left: 250}}),
      GAMES[4],
    ]};
    open();
    expect(await screen.findByRole('heading', {name: 'Ann'})).toBeTruthy();
    expect(stats()).toEqual({Matches: '3', 'Best round': '14', Kills: '1,204', Deaths: '4', 'Most kills': '611'});
    expect(stage().getByText('Level 2')).toBeTruthy();
    expect(stage().getByText('900 XP to level 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', {name: /Halo: Combat Evolved/i}));
    expect(stats()).toEqual({Matches: '2', Won: '1', Lost: '1', 'Best score': '25'});
    const rest = within(screen.getByText(/^Not played yet/));
    expect(rest.getAllByRole('link').map(link => link.textContent)).toEqual(['Black Ops Multiplayer', 'Star Wars: Battlefront', 'Tetris Friends']);
  });

  it('changes the arcade name, keeps the real name beside it, and says when a name is taken', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Pick an arcade name'}));
    const input = await screen.findByLabelText('Arcade name');
    const save = screen.getByRole('button', {name: 'Save name'});
    expect(save).toBeDisabled();
    fireEvent.change(input, {target: {value: 'Taken'}});
    fireEvent.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone else already goes by that name');
    expect(screen.getByRole('heading', {name: 'Ann'})).toBeTruthy();
    fireEvent.change(input, {target: {value: 'Soggy Noodle'}});
    fireEvent.click(save);
    expect(await screen.findByRole('heading', {name: 'Soggy Noodle'})).toBeTruthy();
    expect(screen.getByText('Ann · @ann')).toBeTruthy();
    expect(screen.getByRole('button', {name: 'Change arcade name'})).toBeTruthy();
  });

  it('shows their game character, or their photo when they have not dressed one', async () => {
    player = {...NOTHING, character_url: 'https://city.example.test/avatar/abc.png'};
    const {container} = open();
    await screen.findByRole('heading', {name: 'Ann'});
    const picture = container.querySelector('.player-character');
    expect(picture.getAttribute('src')).toBe(player.character_url);
    fireEvent.error(picture);
    expect(container.querySelector('.player-character')).toBeNull();
    expect(container.querySelector('.profile-who svg')).toBeTruthy();
  });

  it("reads Modern Warfare 3's level from its own save, with no saved matches", async () => {
    saves = {mw2: {'save/profile.json': btoa(JSON.stringify({version: 1, xp: 600, primary: null}))}};
    open();
    expect(await screen.findByRole('heading', {name: 'Modern Warfare 3'})).toBeTruthy();
    expect(stage().getByText('Level 2')).toBeTruthy();
    expect(stage().getByText('900 XP to level 3')).toBeTruthy();
    expect(screen.queryByRole('heading', {name: 'Recent matches'})).toBeNull();
  });

  it('puts matches from every game in one list, newest first, and says they are not verified', async () => {
    player = {...NOTHING,
      recent: [
        match('m-1', '2026-12-20T10:00:00Z', {extras: {round: 9}, kills: 1, deaths: 2}),
        match('m-2', '2026-12-18T10:00:00Z', {title: 'openbf', name: 'Star Wars: Battlefront', map_label: 'Hoth', mode_label: 'Conquest', result: 'won', score: 1200}),
      ],
      tetris: {standings: {marathon: {best_score: 5000}}, runs: [{id: 'r-1', game: 'marathon', started_at: Date.parse('2026-12-19T10:00:00Z') / 1000, complete: true, metrics: {score: 5000, lines: 12, level: 2}}]},
    };
    open();
    const region = within(await screen.findByRole('region', {name: 'Recent matches'}));
    expect(region.getAllByRole('listitem').map(item => [...item.children].slice(0, 3).map(part => part.textContent))).toEqual([
      ['Round 9', 'Black Ops ZombiesKino der Toten, Zombies', '1 kill2 deaths'],
      ['5,000 pts', 'Tetris FriendsMarathon', 'Level 2 · 12 lines'],
      ['Won', 'Star Wars: BattlefrontHoth, Conquest', '1,200 points'],
    ]);
    expect(region.getByText(/not verified/)).toBeTruthy();
    expect(stats()).toEqual({Marathon: '5,000'});
  });

  it('shows eight matches until asked for more', async () => {
    player = {...NOTHING, recent: Array.from({length: 11}, (_, i) => match(`m-${i}`, new Date(Date.UTC(2026, 11, 20, 12, 60 - i)).toISOString()))};
    open();
    const region = within(await screen.findByRole('region', {name: 'Recent matches'}));
    expect(region.getAllByRole('listitem')).toHaveLength(8);
    fireEvent.click(region.getByRole('button', {name: 'Show more'}));
    expect(region.getAllByRole('listitem')).toHaveLength(11);
    expect(region.queryByRole('button', {name: 'Show more'})).toBeNull();
  });

  it('offers a game when nothing was played, and another try when the page cannot load', async () => {
    status = 503;
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Arcade is restarting.');
    status = 200;
    fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
    expect((await screen.findByRole('link', {name: 'Choose a game'})).getAttribute('href')).toBe('/arcade');
    expect(screen.queryByRole('heading', {name: 'Games'})).toBeNull();
  });

  it('shows a partial-load notice with retry and does not cache when optional stats are unavailable', async () => {
    player = {
      ...NOTHING,
      games: [
        game('bo1-zm', 'Black Ops Zombies', {matches: 2, kills: 100, bests: {round: 12}}),
        ...GAMES.slice(1),
      ],
      unavailable: ['bo1_progress'],
    };
    open();
    expect(await screen.findByRole('heading', {name: 'Ann'})).toBeTruthy();
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(/Some stats didn’t load/i);
    // Partial profile must NOT be cached in the 45s cache
    expect(getCached('u-1', 'player:me')).toBeUndefined();

    // Retry bypasses cache and clears notice once server returns complete data
    player = {
      ...player,
      unavailable: [],
      games: [
        game('bo1-zm', 'Black Ops Zombies', {matches: 2, kills: 100, bests: {round: 12}}),
        game('bo1', 'Black Ops Multiplayer', {matches: 1, rank: {level: 12, prestige: 0, xp: 12000, fraction: 0.4, left: 800}}),
        ...GAMES.slice(2),
      ],
    };
    fireEvent.click(within(notice).getByRole('button', {name: 'Try again'}));
    expect(await screen.findByRole('tab', {name: /Black Ops Multiplayer/i})).toBeTruthy();
    expect(screen.queryByText(/Some stats didn’t load/i)).toBeNull();
    expect(getCached('u-1', 'player:me')).toBeTruthy();
  });

  it('customizes the calling card bio and banner through PUT profile/card', async () => {
    player = {...NOTHING, username: 'ann', card: {bio: '', banner: 'starfall', showcase: ''}};
    open();
    fireEvent.click(await screen.findByRole('button', {name: /Customize card/i}));
    const save = await screen.findByRole('button', {name: 'Save card'});
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Bio'), {target: {value: 'Kino solo runner'}});
    fireEvent.click(screen.getByRole('button', {name: 'Crimson Ops'}));
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    expect(await screen.findByRole('status')).toHaveTextContent('Card saved');
    expect(screen.getByText('Kino solo runner')).toBeTruthy();
  });

  it('views another player profile at /arcade/profile/:handle with H2H banner and hides edit controls', async () => {
    roster = [
      {username: 'ann', name: 'Ann', is_me: true, games_played: 2},
      {username: 'bo', name: 'Bo', is_me: false, games_played: 3},
    ];
    peer = {
      ...NOTHING,
      name: 'Bo',
      real_name: 'Bo Example',
      username: 'bo',
      is_me: false,
      card: {bio: 'Battlefront main', banner: 'covenant-cyan', showcase: 'halo-ce'},
      vs_me: {tetris_h2h: {wins: 5, losses: 2, draws: 0}},
      medals: [{id: 'halo-spartan', label: 'Spartan', detail: 'Halo: CE', game: 'halo-ce', tier: 'silver'}],
      games: [
        ...GAMES.slice(0, 3),
        game('halo-ce', 'Halo: Combat Evolved', {matches: 4, won: 3, lost: 1, kills: 40, deaths: 20, rank: {xp: 600, level: 2, fraction: 0.2, left: 400}}),
        GAMES[4],
      ],
    };
    open('/arcade/profile/bo');
    expect(await screen.findByRole('heading', {name: 'Bo'})).toBeTruthy();
    expect(screen.getByText('Battlefront main')).toBeTruthy();
    expect(screen.getByText('5–2')).toBeTruthy();
    expect(screen.getByRole('link', {name: /Back to your profile/i}).getAttribute('href')).toBe('/arcade/profile');
    expect(screen.queryByRole('button', {name: /Customize card/i})).toBeNull();
    expect(screen.queryByRole('button', {name: /Pick an arcade name/i})).toBeNull();
    expect(screen.getByRole('navigation', {name: 'Arcade players'})).toBeTruthy();
  });
});
