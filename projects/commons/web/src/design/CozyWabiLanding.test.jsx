import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import CozyWabiLanding from './CozyWabiLanding.jsx';

describe('home shelves', () => {
  it('links every project from a named shelf', () => {
    render(<MemoryRouter><CozyWabiLanding /></MemoryRouter>);
    const destinations = (shelf) => within(screen.getByRole('region', { name: shelf }))
      .getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(destinations('Play')).toEqual(['/arcade', '/dice', '/fantasy', '/tape']);
    expect(destinations('City & trips')).toEqual(['/bikes', 'https://vital.cozycommons.dev', '/trips', '/crowdset']);
    expect(destinations('Home & tools')).toEqual([
      'https://workout.cozycommons.dev', 'https://chefs.cozycommons.dev', '/floor-planner', '/fridge', '/smart-home',
      'https://sprout.cozycommons.dev', 'https://ping.cozycommons.dev', '/canvas',
    ]);
    expect(screen.queryByRole('link', { name: 'Open Cozy Apps directory' })).not.toBeInTheDocument();
  });
});
