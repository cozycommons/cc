import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import Fantasy from './Fantasy.jsx';
import { demo, moveRegrets, scheduleLuck } from './hindsight.js';

it('calculates opponent strength without the game being graded and separates the residual', () => {
  const [a] = scheduleLuck([
    [['A', 90, 'B', 130], ['C', 100, 'D', 80]],
    [['A', 100, 'C', 90], ['B', 105, 'D', 105]],
  ]).filter(row => row.name === 'A');
  expect(a.rows[0].strength).toBe(5);
  expect(a.rows[0].timing).toBe(25);
  expect(a.differential).toBeCloseTo(a.strength + a.timing);
});

it('keeps unfinished moves and improvements out of the regret ranks', () => {
  expect(moveRegrets([
    { name: 'Still live', settled: false, moved: [1], held: [90] },
    { name: 'Better off', settled: true, moved: [31], held: [12] },
    { name: 'Lost starts', settled: true, moved: [10, 12], held: [30, 29] },
  ]).map(x => [x.name, x.regret])).toEqual([['Lost starts', 37]]);
  expect(demo.injuries.map(x => x.missed)).toEqual([12, 9, 7, 4]);
});

it('loads the public board directly without requesting the fantasy snapshot and switches views', () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    render(<MemoryRouter initialEntries={['/fantasy/hindsight']}><Fantasy /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Hindsight' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Matchups' })).not.toHaveAttribute('aria-current');
    expect(screen.getByText('Demo · 6 weeks')).toBeVisible();
    const top = () => within(screen.getByRole('region', { name: 'Luck leaderboard' })).getAllByText(/^(Glass Cleaners|Orbit|Backboard Club|Late Tip)$/)[0];
    expect(top()).toHaveTextContent(demo.luck[0].name);
    const disclosure = top().closest('summary');
    fireEvent.click(disclosure);
    expect(disclosure.parentElement).toHaveAttribute('open');
    const graph = within(disclosure.parentElement).getByRole('figure', { name: 'Opp. vs. usual by week' });
    expect(graph).toBeVisible();
    expect(within(graph).getAllByRole('listitem')).toHaveLength(6);
    fireEvent.click(within(graph).getByRole('button', { name: /^Week 1 vs\./ }));
    expect(screen.getByText('1035–1140')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Salty' }));
    expect(top()).toHaveTextContent(demo.luck.at(-1).name);
    fireEvent.click(screen.getByRole('button', { name: 'Injuries' }));
    const injuries = screen.getByRole('region', { name: 'Injuries leaderboard' });
    fireEvent.click(within(injuries).getByText('Orbit'));
    expect(within(injuries).getByText('Stephen Curry')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Worst moves' }));
    const regret = screen.getByRole('region', { name: 'Worst moves leaderboard' });
    expect(regret).toBeVisible();
    expect(within(regret).getByText('Nikola Jokić')).toBeVisible();
    expect(within(regret.querySelector('details[open]')).getByText('Kept · 3 starts')).toBeVisible();
    expect(regret.querySelectorAll('img[src^="https://a.espncdn.com/"]')).toHaveLength(6);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});
