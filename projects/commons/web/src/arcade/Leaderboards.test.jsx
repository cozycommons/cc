import React from 'react';
import {render, screen, fireEvent, within, cleanup} from '@testing-library/react';
import {afterEach, it, expect, vi} from 'vitest';
import Leaderboards, {HeadToHead} from './Leaderboards';

afterEach(cleanup);

const row = (place, name, fields, me = false) => ({place, name, me, avatar: '1.gif', best_time_ms: null, best_score: null,
  best_level: null, rank: null, half_stars: null, ...fields});

const everyone = {scope: 'everyone', size: 2, boards: {
  sprint: [row(1, 'Grace', {best_time_ms: 49870}), row(2, 'kat the great', {best_time_ms: 52000, real_name: 'Katherine', username: 'katherine'}),
    row(5, 'Ada', {best_time_ms: 61230}, true)],
  marathon: [row(1, 'Ada', {best_score: 15366, best_level: 4}, true)],
  battle: [row(1, 'Linus', {rank: 3, half_stars: 5})],
}};
const friends = {scope: 'friends', size: 2, boards: {sprint: [row(1, 'Ada', {best_time_ms: 61230}, true)], marathon: [], battle: []}};

function requester() {
  return vi.fn(async path => path === 'head-to-head'
    ? {rivals: [{name: 'Grace', avatar: '12.gif', wins: 3, losses: 1, draws: 1, last_played_at: new Date().toISOString()}]}
    : path.endsWith('friends') ? friends : everyone);
}

it('shows a board per mode with the viewer highlighted, even below the top rows', async () => {
  const request = requester();
  render(<Leaderboards request={request} modes={['sprint', 'marathon', 'battle']} avatarBase="https://player.test/avatars/" />);
  const sprint = within(await screen.findByRole('region', {name: 'Sprint leaderboard'}));
  const rows = sprint.getAllByRole('listitem');
  expect(rows.map(item => item.textContent)).toEqual(['1Grace0:49.87', '2kat the great Katherine0:52.00', '5You1:01.23']);
  expect(rows[2]).toHaveAttribute('aria-current', 'true');
  expect(rows[2]).toHaveAttribute('data-gap');
  expect(rows[0]).not.toHaveAttribute('aria-current');
  expect(within(screen.getByRole('region', {name: 'Marathon leaderboard'})).getByRole('listitem'))
    .toHaveTextContent('15,366 Lv 4');
  expect(within(screen.getByRole('region', {name: 'Battle leaderboard'})).getByRole('listitem'))
    .toHaveTextContent('Rank 3 2.5★');
  expect(within(rows[1]).getByTitle('Katherine @katherine')).toBeVisible();
  expect(rows[0].querySelector('img').getAttribute('src')).toBe('https://player.test/avatars/1.gif');
  const rivals = within(await screen.findByRole('region', {name: 'Head-to-head'}));
  expect(rivals.getByRole('listitem')).toHaveTextContent('Grace3–1–1Today');
  expect(request.mock.calls.map(([path]) => path).sort()).toEqual(['head-to-head', 'leaderboards?scope=everyone']);
});

it('switches to friends and explains an empty friends board', async () => {
  const request = requester();
  render(<Leaderboards request={request} modes={['sprint', 'battle']} avatarBase={null} />);
  await screen.findByRole('region', {name: 'Sprint leaderboard'});
  expect(screen.queryByRole('region', {name: 'Marathon leaderboard'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Friends'}));
  expect(screen.getByRole('button', {name: 'Friends'})).toHaveAttribute('aria-pressed', 'true');
  const battle = within(await screen.findByRole('region', {name: 'Battle leaderboard'}));
  expect(battle.getByText('Play a friend in a 2P room to compare.')).toBeVisible();
  expect(within(screen.getByRole('region', {name: 'Sprint leaderboard'})).getByRole('listitem')).toHaveTextContent('1You1:01.23');
  expect(request).toHaveBeenCalledWith('leaderboards?scope=friends');
});

it('invites a first room match when there is no head-to-head yet', () => {
  render(<HeadToHead rivals={[]} avatarBase={null} />);
  expect(screen.getByText('Play a friend in a 2P room to start a record.')).toBeVisible();
});

it('filters players, toggles Only me, and spotlights the signed-in player row', async () => {
  const request = requester();
  render(<Leaderboards request={request} modes={['sprint', 'marathon', 'battle']} avatarBase={null} />);
  await screen.findByRole('region', {name: 'Sprint leaderboard'});

  const filter = screen.getByRole('searchbox', {name: 'Filter players'});
  fireEvent.change(filter, {target: {value: 'katherine'}});
  const sprint = () => within(screen.getByRole('region', {name: 'Sprint leaderboard'}));
  expect(sprint().getAllByRole('listitem').map(item => item.textContent)).toEqual(['2kat the great Katherine0:52.00']);
  fireEvent.keyDown(filter, {key: 'Escape'});
  expect(filter.value).toBe('');

  fireEvent.click(screen.getByRole('button', {name: 'Only me'}));
  expect(screen.getByRole('button', {name: 'Only me'})).toHaveAttribute('aria-pressed', 'true');
  expect(sprint().getAllByRole('listitem').map(item => item.textContent)).toEqual(['5You1:01.23']);
  expect(within(screen.getByRole('region', {name: 'Battle leaderboard'})).getByText('No rank recorded yet.')).toBeVisible();

  fireEvent.click(screen.getByRole('button', {name: 'Highlight your row'}));
  expect(sprint().getByRole('listitem')).toHaveAttribute('data-spotlight', 'true');
});
