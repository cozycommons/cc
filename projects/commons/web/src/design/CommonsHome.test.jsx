import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import CommonsHome from './CommonsHome.jsx';

describe('home shelves', () => {
  it('links every project from a named shelf', () => {
    render(<MemoryRouter><CommonsHome /></MemoryRouter>);
    const destinations = (shelf) => within(screen.getByRole('region', { name: shelf }))
      .getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(screen.getByRole('link', { name: 'Open Dice: Beer die records and stats.' })).toHaveAttribute('href', '/dice');
    expect(destinations('Play')).toEqual(['/arcade', '/dice', '/fantasy', '/tape']);
    expect(destinations('City & trips')).toEqual(['/bikes', 'https://vital.cozycommons.dev', '/trips', '/crowdset']);
    expect(destinations('Home & tools')).toEqual([
      'https://workout.cozycommons.dev', 'https://move.cozycommons.dev', '/sprint', 'https://colorful.cozycommons.dev', 'https://chefs.cozycommons.dev', '/floor-planner', '/fridge', '/smart-home',
      'https://sprout.cozycommons.dev', 'https://ping.cozycommons.dev', '/canvas',
    ]);
    expect(screen.queryByRole('link', { name: 'Open Cozy Apps directory' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'All projects' })).not.toBeInTheDocument();
  });
});
