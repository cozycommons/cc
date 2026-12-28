import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { readProgress } from '../../../backend/arcade/bo1_web/progress.mjs';
import Bo1Challenges from './Bo1Challenges.jsx';
import { careerChallenges, generalChallenges, gunChallenges, proChallenges } from './bo1Challenges.js';
import { savedGame } from './bo1SavedGame.fixture.js';

const load = (values) => readProgress(savedGame(values));
const pick = (items, label) => items.find((item) => item.label === label);

afterEach(cleanup);

describe('Black Ops challenges', () => {
  it('reads each Pro perk challenge and counts what the game gave away', () => {
    const perks = proChallenges(load({ lightweightFlag3: 1, lightweightKnife: 6, sprinted: 6330 }));
    expect(perks).toHaveLength(15);
    const lightweight = pick(perks, 'Lightweight');
    expect(lightweight).toMatchObject({ owned: true, pro: false, done: 1 });
    expect(lightweight.items).toMatchObject([
      { label: 'Knife kills', value: 6, target: 15, done: false, xp: 2000 }, { value: 0, target: 5 }, { label: 'Offense medals', done: true },
    ]);
    expect(pick(perks, 'Marathon')).toMatchObject({ owned: false, items: [{ label: 'Sprint 26 miles', value: 10, target: 26 }, {}, {}] });
  });

  it('shows the weapons you own with their next tier', () => {
    const guns = gunChallenges(load({ mp5kKillsTier: 2, mp5kKillsToward: 40, mp5kHeadshotsToward: 4 }));
    expect(guns.map((gun) => gun.label)).toEqual(['MP5K', 'M16', 'Olympia', 'HK21', 'Dragunov', 'ASP', 'M1911', 'Makarov', 'M72 LAW', 'Frag']);
    expect(guns[0].items).toMatchObject([
      { label: 'Kills', tier: 2, tiers: 9, value: 40, target: 75, xp: 1000 }, { label: 'Headshots', tier: 0, value: 4, target: 5, xp: 250 },
    ]);
    expect(pick(guns, 'ASP').items[0].target).toBe(5);
    expect(pick(guns, 'M72 LAW').items).toHaveLength(1);
    expect(gunChallenges(load({ 'item29.owned': 1 })).map((gun) => gun.label)).toContain('Enfield');
    expect(gunChallenges(load({ mp5kKillsTier: 31 }))[0].items[0]).toMatchObject({ done: true, tier: 9 });
    expect(gunChallenges(load({ mp5kKillsTier: 9, mp5kKillsToward: 1500 }))[0].items[0]).toMatchObject({ done: true, fraction: 1, xp: 0, tier: 9 });
  });

  it('says from which level a challenge counts, and keeps career totals apart', () => {
    const matches = (values) => generalChallenges(load(values))[0].items.find((item) => item.label === 'Finish matches');
    expect(matches({ finished: 12, finishedTier: 1 })).toMatchObject({ value: 12, target: 50, from: 4 });
    expect(matches({ xp: 163500, finished: 12, finishedTier: 1 })).toMatchObject({ from: 0 });
    const career = careerChallenges(load({ careerKills: 230, careerKillsTier: 1, careerSeconds: 9000 }));
    expect(pick(career, 'Kills')).toMatchObject({ value: 230, target: 400, xp: 5000 });
    expect(pick(career, 'Hours played')).toMatchObject({ value: 2, target: 5, fraction: 0.5 });
    expect(pick(careerChallenges(load({ careerKills: 180 })), 'Kills')).toMatchObject({ value: 100, target: 100, fraction: 1, done: false });
  });

  it('shows the four lists and what to do next', () => {
    render(<Bo1Challenges bytes={load({ xp: 163500, lightweightFlag3: 1, mp5kKillsToward: 8, proReady: 152 })} />);
    expect(screen.getByRole('heading', { name: /^Lightweight.*1 of 3 done$/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /^Scavenger.*Buy Scavenger first$/ })).toBeTruthy();
    fireEvent.click(screen.getByText('Weapons'));
    expect(screen.getByRole('progressbar', { name: 'MP5K: Kills' })).toBeTruthy();
    const kills = screen.getAllByText('Kills')[0].closest('li');
    expect(within(kills).getByText('8 / 10')).toBeTruthy();
    expect(within(kills).getByText('Tier 1 of 9 · 250 XP')).toBeTruthy();
    fireEvent.click(screen.getByText('General'));
    expect(screen.getByText('With: Tomahawk').closest('li').textContent).toContain('Counts from level 30');
    fireEvent.click(screen.getByText('Career'));
    expect(screen.getByText('Hours played')).toBeTruthy();
  });

  it('says when a Pro perk can be bought and when you have it', () => {
    const { rerender } = render(<Bo1Challenges bytes={load({ proReady: 150 })} />);
    const lightweight = () => screen.getByRole('heading', { name: /^Lightweight/ }).textContent;
    expect(lightweight()).toContain('Ready to buy in Loadouts');
    expect(screen.getByText(/Choosing perks starts at level 4/)).toBeTruthy();
    rerender(<Bo1Challenges bytes={load({ proReady: 150, lightweightPro: 1, prestige: 1 })} />);
    expect(lightweight()).toContain('Pro unlocked');
    expect(screen.queryByText(/Choosing perks starts/)).toBeNull();
  });

  it('asks for a match first when there is no save', () => {
    render(<Bo1Challenges bytes={null} />);
    expect(screen.getByText('Play a match first')).toBeTruthy();
  });
});
