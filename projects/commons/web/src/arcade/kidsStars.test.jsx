import React from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import KidsTree from './KidsTree.jsx';
import {growth, keepStars, loadStars, TALLEST} from './kidsStars.js';

beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('grows on every fifth star, after a head start of two, and stops at its tallest', () => {
  expect([0, 2, 3, 7, 8].map((points) => growth(points))).toEqual([{size: 0, stars: 2}, {size: 0, stars: 4}, {size: 1, stars: 0}, {size: 1, stars: 4}, {size: 2, stars: 0}]);
  expect(growth(5000).size).toBe(TALLEST);
});

it('never goes back, and ignores a count that is not a whole number', () => {
  keepStars(9);
  for (const bad of [3, -1, 2.5, '12', null, undefined, Infinity]) keepStars(bad);
  expect(loadStars()).toEqual({points: 9, seen: 0});
  localStorage.setItem('arcade.kids.stars.v1', '{"points":"x"');
  expect(loadStars()).toEqual({points: 0, seen: 0});
});

it('shows what was there before, then grows once with the stars from the last game', async () => {
  keepStars(3);
  const {unmount} = render(<KidsTree />);
  expect(screen.getByRole('button', {name: 'Star tree, 0 stars'})).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.getByRole('button', {name: 'Star tree, 3 stars'})).toHaveClass('has-grown');
  unmount();
  render(<KidsTree />);
  expect(screen.getByRole('button', {name: 'Star tree, 3 stars'})).not.toHaveClass('has-grown');
  fireEvent.click(screen.getByRole('button'));
});
