import {MemoryRouter} from 'react-router-dom';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {
  buildActivityRhythm,
  buildFormPips,
  buildGameCards,
  buildMatchLines,
  computeCareer,
  formatKD,
  formatPlaytime,
  formatWinRate,
  pickSpotlight,
  resolveMedalProgress,
} from './profileData.js';
import {PlayersStrip, VsMeBanner} from './PlayersStrip.jsx';
import {PassportHero} from './PassportHero.jsx';
import {PeerComparison} from './PeerComparison.jsx';
import {TrophyCaseDrawer, TrophyShelf, UnplayedTray} from './TrophyShelf.jsx';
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
    expect(spotlight.headline).toEqual({label: 'Best round', value: 'Round 14', shortValue: '14'});

    const career = computeCareer(richPlayer, played, clientRanks);
    expect(career.gamesPlayed).toBe(5);
    expect(career.totalGames).toBe(6);
    expect(career.arcadeLevel).toBeGreaterThan(50);

    const lines = buildMatchLines(richPlayer);
    expect(lines).toHaveLength(3);
    expect(buildFormPips(lines).map(pip => pip.label)).toEqual(['R14', 'M', 'W']);

    // Unplayed MW3 is hidden from unplayed tray and excluded from totalGames (5 instead of 6)
    const withoutMw3 = {
      ...richPlayer,
      games: richPlayer.games.map(g => (g.id === 'mw2' ? {...g, matches: 0, won: 0, lost: 0, kills: null, deaths: null, seconds: 0} : g)),
    };
    const noMw3Cards = buildGameCards(withoutMw3);
    const mw3Card = noMw3Cards.find(c => c.id === 'mw2');
    expect(mw3Card.played).toBe(false);
    expect(mw3Card.hiddenWhenUnplayed).toBe(true);
    expect(computeCareer(withoutMw3, noMw3Cards.filter(c => c.played)).totalGames).toBe(5);

    // Peer profiles never synthesize a day-by-day activity calendar
    expect(buildActivityRhythm({...richPlayer, is_me: false}, lines)).toBeNull();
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
    const saveBtn = await screen.findByRole('button', {name: 'Save card'});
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

  it('renders TrophyCaseDrawer filtering, PeerComparison bars, Battlefront Story tracker, cartridge keyboard nav, and expandable matches', () => {
    const medalProgress = resolveMedalProgress({
      medal_progress: [
        {id: 'zombie-survivor', label: 'Round 10 Survivor', game: 'bo1-zm', earned: true, tier: 'silver', next_tier: 'gold', current: 14, target: 20, unit: 'round', progress: 0.7, detail: 'Round 14 of 20', criteria: 'Reach Round 10'},
        {id: 'sub-60-sprinter', label: 'Sub-60 Sprinter', game: 'rstris', earned: false, tier: null, next_tier: 'gold', current: 61234, target: 60000, unit: 'ms', progress: 0.98, detail: '1:01.23 vs 1:00.00', criteria: 'Under 1:00.00'},
      ],
    });
    const peer = {
      name: 'Bo',
      is_me: false,
      vs_me: {
        tetris_h2h: {wins: 5, losses: 2, draws: 0},
        summary: {shared_games: 2, my_leads: 1, their_leads: 1, ties: 0},
        metrics: [
          {game: 'bo1-zm', id: 'bo1-zm:round', label: 'Zombies Best Round', my_value: 14, their_value: 10, my_display: 'Round 14', their_display: 'Round 10', lower_is_better: false, leader: 'me'},
          {game: 'rstris', id: 'rstris:sprint', label: 'Tetris Sprint 40L', my_value: 61234, their_value: 58410, my_display: '1:01.23', their_display: '0:58.41', lower_is_better: true, leader: 'them'},
        ],
      },
    };
    const storyPlayer = {
      ...richPlayer,
      games: [
        ...richPlayer.games.slice(0, 4),
        {
          id: 'openbf',
          game: 'openbf',
          name: 'Star Wars: Battlefront',
          matches: 3,
          won: 2,
          lost: 1,
          drawn: 0,
          bests: {captures: 5},
          campaign: {completed: ['bf2_geo1', 'bf2_myg1'], played: ['bf2_geo1', 'bf2_myg1', 'bf2_spa2'], completed_count: 2, total: 18, next_id: 'bf2_spa2'},
          map_bests: [],
        },
      ],
    };
    const cards = buildGameCards(storyPlayer);
    const played = cards.filter(c => c.played);
    const lines = buildMatchLines(storyPlayer);
    const rhythm = buildActivityRhythm(storyPlayer, lines, Date.parse('2026-12-20T12:00:00Z'));

    render(<MemoryRouter>
      <TrophyCaseDrawer medalProgress={medalProgress} />
      <PeerComparison player={peer} />
      <GameDossiers played={played} spotlight={played.find(c => c.id === 'openbf')} covers={() => null} unplayed={[]} lines={lines} />
      <RecentActivity lines={lines} rhythm={rhythm} now={Date.parse('2026-12-20T12:00:00Z')} />
    </MemoryRouter>);

    // Trophy case filter
    expect(screen.getByText('Sub-60 Sprinter')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: /Earned \(1\)/}));
    expect(screen.queryByText('Sub-60 Sprinter')).toBeNull();
    expect(screen.getByText('Round 10 Survivor')).toBeTruthy();

    // Peer comparison
    expect(screen.getByRole('heading', {name: 'You vs Bo'})).toBeTruthy();
    expect(screen.getByText('Zombies Best Round')).toBeTruthy();
    expect(screen.getByText('0:58.41')).toBeTruthy();

    // Battlefront 501st Story tracker
    expect(screen.getByText('501st Journal — Story Campaign')).toBeTruthy();
    expect(screen.getAllByText('2 of 18').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Next: Coruscant/)).toBeTruthy();

    // Cartridge keyboard ArrowRight navigation
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tabs[0], {key: 'ArrowRight'});
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    // Expandable match detail card
    const recentRegion = within(screen.getByRole('region', {name: 'Recent matches'}));
    const expandBtns = recentRegion.getAllByRole('button', {name: /Show details for/i});
    fireEvent.click(expandBtns[0]);
    expect(recentRegion.getByRole('link', {name: /Play /i})).toBeTruthy();
  });
});
