import {MemoryRouter} from 'react-router-dom';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {
  buildFormPips,
  buildGameCards,
  buildMatchLines,
  computeCareer,
  formatKD,
  formatPlaytime,
  formatWinRate,
  pickSpotlight,
} from './profileData.js';
import {PlayersStrip, VsMeBanner} from './PlayersStrip.jsx';
import {PassportHero} from './PassportHero.jsx';
import {TrophyShelf, UnplayedTray} from './TrophyShelf.jsx';
import {GameDossiers} from './GameDossiers.jsx';
import {HandheldsAndWorlds} from './HandheldsAndWorlds.jsx';
import {RecentActivity} from './RecentActivity.jsx';

const richPlayer = {
  user_id: 'u-1',
  name: 'Ann',
  real_name: 'Ann',
  username: 'ann',
  nickname: '',
  avatar: '1.gif',
  character_url: 'https://city.example.test/avatar/ann.png',
  is_me: true,
  card: {bio: 'Late night zombies.', banner: 'crimson-ops', showcase: 'bo1-zm'},
  medals: [
    {id: 'zombies-round', label: 'Round 14 Survivor', detail: 'Kino der Toten', tier: 'gold', icon: 'flame'},
    {id: 'sprint-sub60', label: 'Sub-minute Sprint', detail: '0:54.12', tier: 'silver', icon: 'timer'},
  ],
  handhelds: {
    total_seconds: 7200,
    games: [
      {
        id: 1,
        title: 'Pokemon Emerald',
        platform: 'gba',
        play_seconds: 7200,
        trainer: 'RED',
        in_game_seconds: 18600,
        save_count: 14,
      },
    ],
  },
  worlds: {
    minecraft: {linked: true, ign: 'AnnCraft', verified: true},
  },
  games: [
    {
      id: 'bo1-zm',
      game: 'bo1',
      name: 'Black Ops Zombies',
      matches: 3,
      won: 0,
      lost: 0,
      drawn: 0,
      kills: 1204,
      deaths: 4,
      seconds: 3600,
      best_score: null,
      best_kills: 611,
      bests: {round: 14, headshots: 320, revives: 5, points: 90000},
      map_bests: [{map: 'zombie_theater', map_label: 'Kino der Toten', round: 14}],
      last_played_at: '2026-12-20T10:00:00Z',
      rank: {xp: 600, level: 2, fraction: 0.1, left: 900},
    },
    {
      id: 'bo1',
      game: 'bo1',
      name: 'Black Ops Multiplayer',
      matches: 5,
      won: 3,
      lost: 2,
      drawn: 0,
      kills: 70,
      deaths: 40,
      seconds: 2400,
      best_score: 2100,
      best_kills: 24,
      bests: {},
      combat_record: {
        points: 4500,
        loadout: {
          primary: 'AK74u',
          primary_attachments: ['Grip', 'Rapid Fire'],
          primary_camo: 'Tiger',
          secondary: 'Python',
          perks: ['Lightweight', 'Sleight of Hand', 'Marathon'],
          killstreaks: ['Spy Plane', 'Care Package', 'Blackbird'],
        },
      },
      last_played_at: '2026-12-19T10:00:00Z',
      rank: {xp: 12000, level: 12, prestige: 1, fraction: 0.4, left: 800},
    },
    {
      id: 'mw2',
      game: 'mw2',
      name: 'Modern Warfare 3',
      matches: 2,
      won: 1,
      lost: 1,
      drawn: 0,
      kills: 30,
      deaths: 20,
      seconds: 900,
      best_score: null,
      best_kills: 18,
      bests: {},
      last_played_at: '2026-12-18T10:00:00Z',
      rank: null,
    },
    {
      id: 'halo-ce',
      game: 'halo-ce',
      name: 'Halo: Combat Evolved',
      matches: 2,
      won: 1,
      lost: 1,
      drawn: 0,
      kills: 22,
      deaths: 11,
      seconds: 1200,
      best_score: 25,
      best_kills: null,
      bests: {},
      campaign_missions: ['a10', 'a30'],
      last_played_at: '2026-12-17T10:00:00Z',
      rank: {xp: 250, level: 1, fraction: 0.5, left: 250},
    },
    {
      id: 'openbf',
      game: 'openbf',
      name: 'Star Wars: Battlefront',
      matches: 0,
      won: 0,
      lost: 0,
      drawn: 0,
      kills: null,
      deaths: null,
      seconds: 0,
      best_score: null,
      best_kills: null,
      bests: {},
      last_played_at: null,
      rank: null,
    },
  ],
  recent: [
    {
      id: 'm-1',
      game: 'bo1',
      title: 'bo1-zm',
      name: 'Black Ops Zombies',
      map: 'zombie_theater',
      map_label: 'Kino der Toten',
      mode: 'zclassic',
      mode_label: 'Zombies',
      ended_at: '2026-12-20T10:00:00Z',
      result: null,
      kills: 400,
      deaths: 2,
      score: null,
      extras: {round: 14},
    },
    {
      id: 'm-2',
      game: 'bo1',
      title: 'bo1',
      name: 'Black Ops Multiplayer',
      map: 'mp_nuked',
      map_label: 'Nuketown',
      mode: 'tdm',
      mode_label: 'Team Deathmatch',
      ended_at: '2026-12-19T10:00:00Z',
      result: 'won',
      kills: 20,
      deaths: 10,
      score: null,
      extras: {},
    },
  ],
  tetris: {
    standings: {sprint: {best_time_ms: 54120}, marathon: {best_score: 5000, best_level: 6}, battle: {rank: 8, half_stars: 5}},
    ranks: {sprint: 2, marathon: 1, battle: 3},
    rivals: [{username: 'bob', name: 'Bob', wins: 4, losses: 2, draws: 0}],
    runs: [
      {
        id: 'r-1',
        game: 'marathon',
        started_at: Date.parse('2026-12-19T12:00:00Z') / 1000,
        complete: true,
        metrics: {score: 5000, lines: 12, level: 2},
      },
    ],
  },
};

describe('profileData helpers', () => {
  it('formats playtime, K/D, and win rate cleanly', () => {
    expect(formatPlaytime(30)).toBeNull();
    expect(formatPlaytime(2520)).toBe('42m');
    expect(formatPlaytime(18600)).toBe('5h 10m');
    expect(formatKD(184, 100)).toBe('1.84');
    expect(formatKD(5, 0)).toBe('5.00');
    expect(formatKD(0, 0)).toBeNull();
    expect(formatWinRate(2, 1, 0)).toBe('67%');
    expect(formatWinRate(0, 0, 0)).toBeNull();
  });

  it('builds game cards, spotlight, match lines, form pips, and career telemetry', () => {
    const clientRanks = {mw2: {level: 4, fraction: 0.25, left: 400, held: {id: 'iw5_acr_mp', label: 'ACR'}}};
    const cards = buildGameCards(richPlayer, clientRanks);
    const played = cards.filter(card => card.played);
    const spotlight = pickSpotlight(played, richPlayer.card.showcase);
    expect(spotlight.id).toBe('bo1-zm');
    expect(spotlight.art).toBe('bo1-zm');
    expect(spotlight.headline).toEqual({label: 'Best round', value: 'Round 14'});

    const career = computeCareer(richPlayer, played, clientRanks);
    expect(career.gamesPlayed).toBe(5);
    expect(career.totalGames).toBe(6);
    expect(career.arcadeLevel).toBeGreaterThan(50);

    const lines = buildMatchLines(richPlayer);
    expect(lines).toHaveLength(3);
    expect(buildFormPips(lines).map(pip => pip.label)).toEqual(['R14', 'M', 'W']);
  });
});

describe('profile components', () => {
  it('renders PassportHero, studio drawer with disabled untouched save, and updates card', async () => {
    const request = vi.fn(async () => ({card: {bio: 'Updated bio', banner: 'galactic-gold', showcase: 'bo1'}, avatar: '1.gif'}));
    const onUpdated = vi.fn();
    const cards = buildGameCards(richPlayer);
    const played = cards.filter(card => card.played);
    const spotlight = pickSpotlight(played, richPlayer.card.showcase);
    const career = computeCareer(richPlayer, played);

    render(<MemoryRouter>
      <PassportHero
        player={richPlayer}
        career={career}
        spotlight={spotlight}
        profile={{user_id: 'u-1', display_name: 'Ann', username: 'ann'}}
        request={request}
        onUpdated={onUpdated}
      />
    </MemoryRouter>);

    expect(screen.getByRole('heading', {name: 'Ann'})).toBeTruthy();
    expect(screen.getByText('Late night zombies.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', {name: /Customize card/i}));
    const saveBtn = screen.getByRole('button', {name: 'Save card'});
    expect(saveBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Bio'), {target: {value: 'Updated bio'}});
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);

    expect(await screen.findByRole('status')).toHaveTextContent('Card saved');
    expect(request).toHaveBeenCalledWith('profile/card', 'PUT', expect.objectContaining({bio: 'Updated bio'}));
    expect(onUpdated).toHaveBeenCalled();
  });

  it('renders PlayersStrip, VsMeBanner, TrophyShelf, GameDossiers, HandheldsAndWorlds, and RecentActivity', () => {
    const clientRanks = {mw2: {level: 4, fraction: 0.25, left: 400, held: {id: 'iw5_acr_mp', label: 'ACR'}}};
    const cards = buildGameCards(richPlayer, clientRanks);
    const played = cards.filter(card => card.played);
    const unplayed = cards.filter(card => !card.played);
    const spotlight = pickSpotlight(played, richPlayer.card.showcase);
    const lines = buildMatchLines(richPlayer);

    render(<MemoryRouter>
      <PlayersStrip
        players={[
          {username: 'ann', name: 'Ann', is_me: true, games_played: 5},
          {username: 'bob', name: 'Bob', is_me: false, games_played: 3},
        ]}
        currentHandle="bob"
        isMe={false}
      />
      <VsMeBanner player={{is_me: false, vs_me: {tetris_h2h: {wins: 4, losses: 2, draws: 0}}}} />
      <TrophyShelf medals={richPlayer.medals} />
      <GameDossiers played={played} spotlight={spotlight} covers={() => null} unplayed={unplayed} lines={lines} />
      <HandheldsAndWorlds player={richPlayer} isMe />
      <RecentActivity lines={lines} now={Date.parse('2026-12-20T11:00:00Z')} />
    </MemoryRouter>);

    expect(screen.getByRole('navigation', {name: 'Arcade players'})).toBeTruthy();
    expect(screen.getByText('Back to your profile')).toBeTruthy();
    expect(screen.getByText('4–2')).toBeTruthy();
    expect(screen.getByText('Round 14 Survivor')).toBeTruthy();
    expect(screen.getByText('Trainer RED')).toBeTruthy();
    expect(screen.getByText('AnnCraft')).toBeTruthy();
    expect(within(screen.getByRole('tabpanel')).getByText('Recent Zombies log')).toBeTruthy();

    const rest = within(screen.getByText(/^Not played yet/));
    expect(rest.getAllByRole('link').map(link => link.textContent)).toEqual(['Star Wars: Battlefront']);

    const recentRegion = within(screen.getByRole('region', {name: 'Recent matches'}));
    expect(recentRegion.getAllByRole('listitem')).toHaveLength(3);
    expect(recentRegion.getByRole('radio', {name: 'Tetris'})).toBeTruthy();
    fireEvent.click(recentRegion.getByRole('radio', {name: 'Tetris'}));
    expect(recentRegion.getAllByRole('listitem')).toHaveLength(1);
  });

  it('hides UnplayedTray when empty', () => {
    const {container} = render(<MemoryRouter><UnplayedTray unplayed={[]} /></MemoryRouter>);
    expect(container.firstChild).toBeNull();
  });
});
