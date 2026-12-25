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
    expect(destinations('Home & tools')).toEqual(['/chefs', '/floor-planner', '/fridge', '/smart-home', 'https://sprout.cozycommons.dev']);
    expect(screen.getByRole('link', { name: 'Open Cozy Apps directory' })).toHaveAttribute('href', 'https://apps.cozycommons.dev');
  });
});
