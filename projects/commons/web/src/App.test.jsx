import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.jsx';

vi.mock('./contexts/SupabaseContext.jsx', () => ({
  SupabaseProvider: ({ children }) => <div data-testid="supabase-provider">{children}</div>,
}));

vi.mock('./dice/App.jsx', () => ({
  default: () => <div>Dice application</div>,
}));

vi.mock('@cozy/design-system/dice/App.jsx', () => ({
  default: () => <div>Dice design system</div>,
}));

vi.mock('./coach/CoachApp.jsx', () => ({ default: () => <div>Tape application</div> }));

vi.mock('./admin/Admin.jsx', () => ({ default: () => <div>Admin analytics</div> }));

vi.mock('./crowdset/Crowdset.jsx', () => ({ default: () => <div>Crowdset application</div> }));
vi.mock('./sousvide/SousVideApp.jsx', () => ({ default: () => <div>Sous vide planner</div> }));
vi.mock('./trips/TripsApp.jsx', () => ({ default: () => <div>Cozy Trips application</div> }));

describe('top-level routes', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
  });

  afterEach(cleanup);

  it('serves the Commons project picker home page with a Dice project card', async () => {
    const { container } = render(<App />);

    expect(await screen.findByRole('main')).toBeInTheDocument();
    expect(container).not.toBeEmptyDOMElement();
    expect(await screen.findByRole('region', { name: 'Play' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Open Dice:/ })).toHaveAttribute('href', '/dice');
    expect(screen.getByRole('link', { name: /^Open Crowdset:/ })).toHaveAttribute('href', '/crowdset');
    expect(screen.getByRole('link', { name: /^Open Trips:/ })).toHaveAttribute('href', '/trips');
  });

  it('shares Supabase with Cozy Trips and preserves direct trip links', async () => {
    window.history.replaceState({}, '', '/trips/trip-id');
    render(<App />);
    expect(await screen.findByText('Cozy Trips application')).toBeInTheDocument();
    expect(screen.getByTestId('supabase-provider')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/trips/trip-id');
  });

  it('serves agent setup without requiring the Supabase provider', async () => {
    window.history.replaceState({}, '', '/connect');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Connect your agent' })).toBeInTheDocument();
    expect(screen.queryByTestId('supabase-provider')).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/connect');
  });

  it('serves the admin workspace at its direct URL', async () => {
    window.history.replaceState({}, '', '/admin');
    render(<App />);
    expect(await screen.findByText('Admin analytics')).toBeInTheDocument();
  });

  it('serves Crowdset at its canonical URL', async () => {
    window.history.replaceState({}, '', '/crowdset');
    render(<App />);
    expect(await screen.findByText('Crowdset application')).toBeInTheDocument();
  });

  it('serves dedicated Crowdset watch links', async () => {
    window.history.replaceState({}, '', '/crowdset/isoknock-niteharts-2026');
    render(<App />);
    expect(await screen.findByText('Crowdset application')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/crowdset/isoknock-niteharts-2026');
  });

  it('redirects old Crowdset links while preserving query and recording anchor', async () => {
    window.history.replaceState({}, '', '/crowd-set?view=set#recording-123');
    render(<App />);
    expect(await screen.findByText('Crowdset application')).toBeInTheDocument();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/crowdset?view=set#recording-123');
  });

  it('moves old sous vide links into Cozy Chefs, keeping the screen', async () => {
    window.history.replaceState({}, '', '/sousvide#cooking');
    render(<App />);
    expect(await screen.findByText('Sous vide planner')).toBeInTheDocument();
    expect(window.location.pathname + window.location.hash).toBe('/chefs/sousvide#cooking');
  });

  it.each([
    ['?scene=rush', '?scene=rush'],
    ['?scene=rush&code=x#access_token=y&refresh_token=z', '?scene=rush'],
    ['?code=x#access_token=y', ''],
    ['?scene=rush%26code%3Dx', '?scene=rush%26code%3Dx'],
  ])('sends old Rhino Rush links (%s) to its own site with only the scene', async (from, to) => {
    window.history.replaceState({}, '', '/arcade/cousin-game' + from);
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Open Rhino Rush' }))
      .toHaveAttribute('href', 'https://rhino-rush.cozycommons.dev/' + to);
  });

  it('preserves Tape profile and replay parameters in compact links', async () => {
    window.history.replaceState({}, '', '/tape@matt?study=match');
    render(<App />);
    expect(await screen.findByText('Tape application')).toBeInTheDocument();
    expect(window.location.pathname + window.location.search).toBe('/tape/@matt?study=match');
  });

  it('returns retired scene links to the project picker', async () => {
    window.history.replaceState({}, '', '/scene');
    render(<App />);

    await waitFor(() => expect(window.location.pathname).toBe('/'));
    expect(await screen.findByRole('region', { name: 'Play' })).toBeInTheDocument();
  });

  it('serves Dice and initializes Supabase under /dice', async () => {
    window.history.replaceState({}, '', '/dice/profile/player-id');

    render(<App />);

    expect(await screen.findByText('Dice application')).toBeInTheDocument();
    expect(screen.getByTestId('supabase-provider')).toBeInTheDocument();
  });

  it('serves the Commons component library at /design', async () => {
    window.history.replaceState({}, '', '/design');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('heading', { name: /^Cozy Design$/i })).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'Back to Commons' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('heading', { name: /Commons palette/i })).toBeInTheDocument();
  });

  it('serves the Dice design system at /design/dice', async () => {
    window.history.replaceState({}, '', '/design/dice');

    render(<App />);

    await waitFor(() => expect(screen.getByText('Dice design system')).toBeInTheDocument());
  });
});
