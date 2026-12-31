import React from 'react';
import {MemoryRouter, useLocation} from 'react-router-dom';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const registerPageAgentSpy = vi.fn(() => () => {});
vi.mock('@/components/ui/agent', () => ({registerPageAgent: (...args) => registerPageAgentSpy(...args)}));

import ArcadeHome from './ArcadeHome.jsx';
import SeriesPage from './SeriesPage.jsx';
import {SERIES, rstrisHubFor} from './games.js';
import {playedWhen, recentGames, rememberGame} from './recentGames.js';

const GAMES = [
  {id: 'sprint', title: 'Sprint', shell: true},
  {id: 'marathon', title: 'Marathon', shell: true},
  {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash'},
  {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true},
  {id: 'boxhead-zombie-wars', title: 'Boxhead: The Zombie Wars', kind: 'flash'},
  {id: 'halo-ce', title: 'Halo: Combat Evolved (OpenCE)', kind: 'web_bundle', coop: true},
  {id: 'bejeweled-blitz', title: 'Bejeweled Blitz', kind: 'web_bundle', group: 'Classic Games'},
  {id: 'bubble-meadow', title: 'Bubble Meadow', kind: 'web_bundle', group: 'Kids'},
];

function Where() {
  const {pathname, search, state} = useLocation();
  return <output data-testid="where">{pathname + search}{state?.play ? ' play' : ''}</output>;
}

function open({at = '/arcade', games = GAMES, request = async () => ({rooms: []}), ...props} = {}) {
  return render(<MemoryRouter initialEntries={[at]}>
    <ArcadeHome games={games} hub={rstrisHubFor(games)} guest={false} canSignIn request={request} {...props} />
    <Where />
  </MemoryRouter>);
}

const shelf = name => within(screen.getByRole('region', {name}));
const titles = name => shelf(name).getAllByRole('listitem').map(item => item.querySelector('strong').textContent);

describe('Arcade home', () => {
  beforeEach(() => localStorage.clear());

  it('lists each game once, on the shelf for how you start it', () => {
    open({externalServices: [{id: 'world-one', title: 'World One'}]});
    expect(titles('Play now')).toEqual(['Tetris Friends', 'Armor Mayhem', 'Boxhead', 'Bejeweled Blitz']);
    expect(titles('With friends')).toEqual(['Black Ops', 'Halo: Combat Evolved']);
    expect(titles('Always-on worlds')).toEqual(['World One', 'Minecraft Beta']);
    expect(titles('Needs your PC')).toEqual(['MW Remastered']);
    expect(titles('Kids')).toEqual(['Cozy Kids']);
    expect(screen.queryByText('Bubble Meadow')).toBeNull();
    const links = {'Black Ops': '/arcade/bo1', 'Halo: Combat Evolved': '/arcade/halo', 'Minecraft Beta': '/arcade/minecraft', 'MW Remastered': '/arcade/h1', 'Cozy Kids': '/arcade/kids'};
    for (const [name, href] of Object.entries(links)) expect(screen.getByRole('link', {name}).getAttribute('href')).toBe(href);
  });

  it('puts a handheld game with the games you play alone', () => {
    open({games: [...GAMES, {id: 'pokemon-gen1', title: 'Pokémon', kind: 'web_bundle', group: 'Handheld Games'},
      {id: 'handheld', title: 'Game Boy & DS', kind: 'web_bundle', group: 'Handheld Games'}]});
    expect(titles('Play now').slice(-2)).toEqual(['Pokémon', 'Game Boy & DS']);
    expect(shelf('Play now').getByText('Touch, keyboard or gamepad')).toBeTruthy();
    expect(titles('With friends')).toEqual(['Black Ops', 'Halo: Combat Evolved']);
    expect(shelf('Play now').getByText('Touch or keyboard')).toBeTruthy();
  });

  it('shows guests every browser game, and hides uninstalled ones once signed in', () => {
    const games = GAMES.filter(game => game.kind !== 'web_bundle');
    const guest = open({games, guest: true});
    expect(titles('With friends')).toEqual(['Black Ops', 'Modern Warfare 2', 'Halo: Combat Evolved', 'Battlefront']);
    expect(screen.getByRole('link', {name: 'Modern Warfare 2'}).getAttribute('href')).toBe('/arcade/mw2');
    expect(screen.getByRole('link', {name: 'Modern Warfare 2'}).closest('li').textContent).toContain('Experimental');
    expect(screen.getByRole('link', {name: /Sign in/})).toBeTruthy();
    guest.unmount();
    open({games});
    expect(titles('With friends')).toEqual(['Black Ops']);
  });

  it('leaves Modern Warfare 3 off the page while Modern Warfare 2 runs on its bundle', () => {
    rememberGame('mw2');
    open({games: [...GAMES, {id: 'mw2', title: 'Modern Warfare 3', kind: 'web_bundle'}]});
    expect(titles('With friends')).toContain('Modern Warfare 2');
    expect(screen.queryByText('Modern Warfare 3')).toBeNull();
    expect(screen.queryByRole('link', {name: /^Continue/})).toBeNull();
  });

  it('starts a game from its card and keeps its page one link away', () => {
    open();
    expect(screen.getByRole('link', {name: 'About Armor Mayhem'}).getAttribute('href')).toBe('/arcade?game=armor-mayhem');
    fireEvent.click(screen.getByRole('link', {name: 'Armor Mayhem'}));
    expect(screen.getByTestId('where').textContent).toBe('/arcade?game=armor-mayhem play');
  });

  it('asks which game before it starts one from a series', () => {
    open();
    expect(screen.queryByRole('link', {name: 'About Boxhead'})).toBeNull();
    fireEvent.click(screen.getByRole('link', {name: 'Boxhead'}));
    expect(screen.getByTestId('where').textContent).toBe('/arcade?game=boxhead');
  });

  it('continues the last Halo match, while its card opens the lobby', () => {
    rememberGame('halo-ce');
    open();
    expect(screen.getByRole('link', {name: 'Continue Halo: Combat Evolved'}).getAttribute('href')).toBe('/arcade/halo?play=1');
  });

  it('shows the profile card before the games finish loading, so nothing moves under a tap', () => {
    open({ready: false, identity: {user_id: 'u-1', display_name: 'Ann'}, request: async () => new Promise(() => {})});
    expect(screen.getByRole('link', {name: 'View profile'})).toBeTruthy();
  });

  it('starts the game picked from the series page', () => {
    window.scrollTo = vi.fn();
    render(<MemoryRouter initialEntries={['/arcade?game=boxhead']}>
      <SeriesPage series={SERIES[0]} games={GAMES} /><Where />
    </MemoryRouter>);
    expect(titles('Which Boxhead?')).toEqual(['Boxhead 2Play Rooms', 'Boxhead: The Zombie Wars']);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    fireEvent.click(screen.getByRole('link', {name: 'Boxhead: The Zombie Wars'}));
    expect(screen.getByTestId('where').textContent).toBe('/arcade?game=boxhead-zombie-wars play');
  });

  it('leads with the player’s levels and a way to their profile', async () => {
    const game = (id, name, level, last_played_at = null) => ({id, name, last_played_at, rank: level && {level, prestige: 0}});
    const player = {name: 'Ann', games: [game('bo1-zm', 'Black Ops Zombies', 2, '2026-12-20T10:00:00Z'), game('mw2', 'Modern Warfare 3'), game('halo-ce', 'Halo', 5, '2026-12-22T10:00:00Z'), game('openbf', 'Battlefront', 9)],
      tetris: {standings: {sprint: {best_time_ms: 61234}}, runs: []}};
    open({request: async path => (path === 'player' ? player : {rooms: []})});
    const card = within(screen.getByRole('region', {name: 'Your arcade profile'}));
    expect(await card.findByText('Ann')).toBeTruthy();
    expect(card.getAllByRole('listitem').map(item => item.textContent)).toEqual(['Halo Level 5', 'Black Ops Zombies Level 2', 'Tetris Sprint 1:01.23']);
    expect(card.getByRole('link', {name: 'View profile'}).getAttribute('href')).toBe('/arcade/profile');
  });

  it('shows the player calling card banner, bio, and earned medal count on the passport', async () => {
    const player = {
      name: 'Ann',
      card: {banner: 'emerald', bio: 'Chasing sub-50 sprint'},
      medals: [{id: 'sprint-bronze'}, {id: 'first-win'}, {id: 'halo-slayer'}],
      games: [{id: 'halo-ce', name: 'Halo', last_played_at: '2026-12-22T10:00:00Z', rank: {level: 5, prestige: 0}}],
      tetris: {standings: {}, runs: []},
    };
    open({request: async path => (path === 'player' ? player : {rooms: []})});
    const region = screen.getByRole('region', {name: 'Your arcade profile'});
    const card = within(region);
    expect(await card.findByText('Chasing sub-50 sprint')).toBeTruthy();
    expect(region.getAttribute('data-banner')).toBe('emerald');
    expect(card.getByText('3 medals')).toBeTruthy();
    expect(card.getAllByRole('listitem').map(item => item.textContent)).toEqual(['Halo Level 5']);
  });

  it('still links to the profile when it cannot be read, and offers guests a sign-in', () => {
    const failed = open({identity: {display_name: 'Ann'}, request: async () => {throw new Error('down');}});
    const card = () => within(screen.getByRole('region', {name: 'Your arcade profile'}));
    expect(card().getByText('Ann')).toBeTruthy();
    expect(card().getByRole('link', {name: 'View profile'})).toBeTruthy();
    failed.unmount();
    open({guest: true});
    expect(card().getByRole('link', {name: 'Sign in'})).toBeTruthy();
  });

  it('finds games by name, series entry or publisher words', () => {
    open();
    const search = screen.getByRole('searchbox', {name: 'Search games'});
    fireEvent.change(search, {target: {value: 'zombie wars'}});
    expect(titles('Play now')).toEqual(['Boxhead']);
    expect(screen.queryByRole('region', {name: 'With friends'})).toBeNull();
    fireEvent.change(search, {target: {value: 'call of duty'}});
    expect(titles('With friends')).toEqual(['Black Ops']);
    fireEvent.change(search, {target: {value: 'chess'}});
    expect(screen.getByText('No games match “chess”.')).toBeTruthy();
  });

  it('keeps the chosen shelf in the address', () => {
    open({at: '/arcade?show=friends'});
    expect(screen.queryByRole('region', {name: 'Play now'})).toBeNull();
    expect(titles('With friends')).toContain('Black Ops');
    fireEvent.click(screen.getByRole('radio', {name: 'Worlds'}));
    expect(screen.getByTestId('where').textContent).toBe('/arcade?show=worlds');
    fireEvent.click(screen.getByRole('radio', {name: 'All'}));
    expect(screen.getByTestId('where').textContent).toBe('/arcade');
  });

  it('offers the last two games again, with the saved level', async () => {
    rememberGame('armor-mayhem');
    rememberGame('marathon');
    rememberGame('mw2-maps');
    const files = {'save/profile.json': btoa(JSON.stringify({version: 1, xp: 600, primary: null}))};
    const request = vi.fn(async path => (path === 'web-profiles/mw2' ? {rev: 1, files} : {rooms: []}));
    open({games: [...GAMES, {id: 'mw2', title: 'MW3', kind: 'web_bundle'}], request});
    expect(titles('Continue playing')).toEqual(['Modern Warfare 2', 'Tetris Friends']);
    expect(await screen.findByText('Level 2 · 900 XP to 3')).toBeTruthy();
    expect(screen.getByRole('link', {name: 'Continue Modern Warfare 2'}).getAttribute('href')).toBe('/arcade/mw2');
  });

  it('lists open rooms you can join, and skips full ones and games that fail to answer', async () => {
    const room = (code, name, extra) => ({code, member_count: 2, max_players: 4, settings: {map_label: 'Dome'}, members: [{name, is_host: true}], ...extra});
    const request = async path => {
      if (path === 'bo1/rooms') return {rooms: [room('mp-1', 'Ann'), room('mp-2', 'Full', {member_count: 4})]};
      if (path === 'mw3/rooms') return {rooms: [
        room('dome-1', 'Me', {is_host: true, settings: {map: 'mp_dome', map_label: 'Dome'}}),
        room('rust-1', 'Me', {is_host: true, settings: {map: 'mp_rust', map_label: 'Rust'}}),
      ]};
      if (path === 'halo/rooms') return {rooms: [room('blood-1', 'Bo', {max_players: undefined})]};
      throw new Error('down');
    };
    open({request});
    const rooms = within(await screen.findByRole('list', {name: 'Open rooms'}));
    expect(rooms.getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'Ann is playing Black Ops Dome, 2 of 4 playersJoin',
      'Your Modern Warfare 2 room Rust, 2 of 4 playersOpen',
      'Bo is playing Halo Dome, 2 playersJoin',
    ]);
    expect(rooms.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['/arcade/bo1/mp-1', '/arcade/mw2/rust-1', '/arcade/halo/blood-1']);
  });

  it('names a Battlefront room by what it plays', async () => {
    const room = (code, kind) => ({code, member_count: 2, max_players: 8, settings: {map_label: 'Mos Eisley', kind}, members: [{name: 'Cy', is_host: true}]});
    open({request: async path => ({rooms: path === 'openbf/rooms' ? [room('a', 'battle'), room('b', 'story'), room('c', 'galactic')] : []})});
    const rooms = within(await screen.findByRole('list', {name: 'Open rooms'}));
    expect(rooms.getAllByRole('listitem').map(item => item.textContent.match(/Battlefront (.*), 2 of/)[1])).toEqual(['Mos Eisley', 'Story', 'Galactic Conquest']);
  });

  it('polls /arcade/coop/rooms every 20s and ignores coop room fetch errors gracefully', async () => {
    vi.useFakeTimers();
    try {
      let coopCalls = 0;
      const request = vi.fn(async path => {
        if (path === 'coop/rooms') {
          coopCalls += 1;
          if (coopCalls === 1) return {rooms: [{room: 'bh-live1', game_id: 'boxhead-2play', host_name: 'Sam'}]};
          if (coopCalls === 2) throw new Error('coop down');
          return {rooms: [{room: 'bh-live2', game_id: 'boxhead-2play', host_name: 'Alex'}]};
        }
        return {rooms: []};
      });
      open({request});
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(request).toHaveBeenCalledWith('coop/rooms');
      expect(screen.getByText(/Sam wants a second player/)).toBeTruthy();

      // Second poll fails: keeps previous room without crashing.
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(coopCalls).toBe(2);
      expect(screen.getByText(/Sam wants a second player/)).toBeTruthy();

      // Third poll succeeds with a new room: updates live without reload.
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(coopCalls).toBe(3);
      expect(screen.getByText(/Alex wants a second player/)).toBeTruthy();
      expect(screen.queryByText(/Sam wants a second player/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows 3 rooms by default and lets players expand and collapse all active rooms', async () => {
    const room = (code, name) => ({code, member_count: 1, max_players: 4, settings: {map_label: 'Nuketown'}, members: [{name, is_host: true}]});
    const request = async path => {
      if (path === 'bo1/rooms') {
        return {rooms: [room('r1', 'Ann'), room('r2', 'Bo'), room('r3', 'Cy')]};
      }
      if (path === 'coop/rooms') {
        return {rooms: [
          {room: 'bh1', game_id: 'boxhead-2play', host_name: 'Dee'},
          {room: 'bh2', game_id: 'boxhead-2play', host_name: 'Eli'},
        ]};
      }
      return {rooms: []};
    };
    open({request});
    const list = await screen.findByRole('list', {name: 'Open rooms'});
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);

    const expandBtn = screen.getByRole('button', {name: 'Show all 5 rooms'});
    expect(expandBtn).toHaveAttribute('data-slot', 'button');
    fireEvent.click(expandBtn);
    expect(within(list).getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByText(/Eli wants a second player/)).toBeTruthy();

    const collapseBtn = screen.getByRole('button', {name: 'Show fewer'});
    fireEvent.click(collapseBtn);
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
  });

  it('asks for no rooms or levels until the account is ready', async () => {
    rememberGame('mw2');
    const request = vi.fn(async () => ({rooms: []}));
    const waiting = open({ready: false, request});
    waiting.unmount();
    open({guest: true, request});
    await waitFor(() => expect(screen.getByRole('region', {name: 'Play now'})).toBeTruthy());
    expect(request).not.toHaveBeenCalled();
  });

  it('uses package covers, and draws a different one for each Call of Duty game without them', () => {
    const covers = {bo1: '/arcade/v/abc/assets/bo1.jpg'};
    const art = id => document.querySelector(`.home-card [data-mode="${id}"]`);
    open({guest: true, covers});
    expect(art('bo1').querySelector('img').getAttribute('src')).toMatch(/bo1\.jpg$/);
    const drawn = ['mw2-maps', 'h1'].map(id => art(id).querySelector('svg').innerHTML);
    expect(new Set(drawn).size).toBe(2);
  });

  it('focuses search on / hotkey, clears on Escape or inline clear, and keeps the single shelf filter row', () => {
    open();
    expect(screen.queryByRole('group', {name: 'Filter by category'})).toBeNull();
    const search = screen.getByRole('searchbox', {name: 'Search games'});
    expect(document.activeElement).not.toBe(search);
    fireEvent.keyDown(window, {key: '/'});
    expect(document.activeElement).toBe(search);

    fireEvent.change(search, {target: {value: 'chess'}});
    expect(screen.getByText('No games match “chess”.')).toBeTruthy();
    fireEvent.keyDown(search, {key: 'Escape'});
    expect(search.value).toBe('');

    fireEvent.change(search, {target: {value: 'halo'}});
    fireEvent.click(screen.getByRole('button', {name: 'Clear search'}));
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
  });

  it('avoids duplicate registerPageAgent, guards / in overlays, and handles grid keys cleanly', () => {
    registerPageAgentSpy.mockClear();
    rememberGame('armor-mayhem');
    rememberGame('halo-ce');
    open();
    // #4: Arcade.jsx owns registerPageAgent(); ArcadeHome must not call it again.
    expect(registerPageAgentSpy).not.toHaveBeenCalled();

    // #8: "/" must not steal focus when a drawer, dialog, or menu is open.
    const search = screen.getByRole('searchbox', {name: 'Search games'});
    const drawer = document.createElement('aside');
    drawer.className = 'arcade-drawer';
    const drawerBtn = document.createElement('button');
    drawer.appendChild(drawerBtn);
    document.body.appendChild(drawer);
    try {
      drawerBtn.focus();
      fireEvent.keyDown(drawerBtn, {key: '/'});
      expect(document.activeElement).toBe(drawerBtn);
      expect(document.activeElement).not.toBe(search);
    } finally {
      drawer.remove();
    }

    // #9: grid keys ignore modifiers, do not move sideways at vertical edges, and leave Home/End alone.
    const playNowLinks = within(screen.getByRole('region', {name: 'Play now'}))
      .getAllByRole('listitem')
      .map(item => item.querySelector('.home-card-link'));
    playNowLinks[1].focus();
    fireEvent.keyDown(playNowLinks[1], {key: 'ArrowLeft', altKey: true});
    expect(document.activeElement).toBe(playNowLinks[1]);
    fireEvent.keyDown(playNowLinks[1], {key: 'ArrowRight', ctrlKey: true});
    expect(document.activeElement).toBe(playNowLinks[1]);
    fireEvent.keyDown(playNowLinks[1], {key: 'ArrowUp'});
    expect(document.activeElement).toBe(playNowLinks[1]);
    fireEvent.keyDown(playNowLinks[1], {key: 'ArrowDown'});
    expect(document.activeElement).toBe(playNowLinks[1]);
    const homeEvent = new KeyboardEvent('keydown', {key: 'Home', bubbles: true, cancelable: true});
    playNowLinks[1].dispatchEvent(homeEvent);
    expect(homeEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(playNowLinks[1]);
    const endEvent = new KeyboardEvent('keydown', {key: 'End', bubbles: true, cancelable: true});
    playNowLinks[1].dispatchEvent(endEvent);
    expect(endEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(playNowLinks[1]);

    fireEvent.keyDown(playNowLinks[0], {key: 'ArrowRight'});
    expect(document.activeElement).toBe(playNowLinks[1]);
    fireEvent.keyDown(playNowLinks[1], {key: 'ArrowLeft'});
    expect(document.activeElement).toBe(playNowLinks[0]);
  });
});

describe('recent games', () => {
  beforeEach(() => localStorage.clear());

  it('keeps the newest first without repeats and survives a damaged entry', () => {
    ['bo1', 'mw2', 'bo1'].forEach(rememberGame);
    expect(recentGames().map(entry => entry.id)).toEqual(['bo1', 'mw2']);
    localStorage.setItem('arcade.recent', '{"nope":1}');
    expect(recentGames()).toEqual([]);
  });

  it('counts calendar days, not hours', () => {
    const now = new Date(2026, 11, 23, 0, 30).getTime();
    expect(playedWhen(now - 60_000, now)).toBe('Played today');
    expect(playedWhen(now - 3_600_000, now)).toBe('Played yesterday');
    expect(playedWhen(now - 5 * 86_400_000, now)).toBe('Played 5 days ago');
  });
});
