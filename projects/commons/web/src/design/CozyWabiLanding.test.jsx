import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import CozyWabiLanding from './CozyWabiLanding.jsx';

describe('home shelf', () => {
  it('links the home projects and Cozy Apps directory', () => {
    render(<MemoryRouter><CozyWabiLanding /></MemoryRouter>);
    const apps = screen.getByRole('link', { name: 'Open Cozy Apps directory' });
    expect(apps.getAttribute('href')).toBe('https://apps.cozycommons.dev');
    expect(screen.getByRole('link', { name: /Open Tape/ })).toHaveAttribute('href', '/tape');
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    for (const path of ['/dice', '/crowdset', '/fantasy', '/trips', '/bikes', '/floor-planner']) expect(links).toContain(path);
  });
});
