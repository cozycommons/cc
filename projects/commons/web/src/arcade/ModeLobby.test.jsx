import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ModeLobby, { rstrisHubFor } from './ModeLobby.jsx';

const GAMES = [
  { id: 'sprint', title: 'Sprint', shell: true },
  { id: 'marathon', title: 'Marathon', shell: true },
  { id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true },
  { id: 'halo-ce', title: 'Halo: Combat Evolved (OpenCE)', kind: 'web_bundle', coop: true },
];

describe('ModeLobby Xbox spotlight', () => {
  function renderLobby(props = {}) {
    return render(
      <MemoryRouter>
        <ModeLobby games={GAMES} hub={rstrisHubFor(GAMES)} detail={null} guest={false} canSignIn
          recipes={[]} coopRooms={[]} {...props} />
      </MemoryRouter>,
    );
  }

  it('features Xbox games in a spotlight above the catalog, not in the Classic grid', () => {
    renderLobby();
    const spotlight = screen.getByRole('heading', { name: 'Halo: Combat Evolved (OpenCE)' }).closest('section');
    const classicSection = screen.getByRole('heading', { name: /Classic Games/i }).closest('section');

    expect(within(spotlight).getByText(/Featured · Xbox Games/)).toBeTruthy();
    expect(within(classicSection).getByText('Boxhead 2Play Rooms')).toBeTruthy();
    expect(within(classicSection).queryByText(/Halo/)).toBeNull();
    expect(spotlight.compareDocumentPosition(classicSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('launches from the spotlight and opens a game info modal', async () => {
    const onMode = vi.fn();
    renderLobby({ onMode });
    fireEvent.click(screen.getByRole('button', { name: 'Play now' }));
    expect(onMode).toHaveBeenCalledWith('halo-ce');

    fireEvent.click(screen.getByRole('button', { name: 'Game info' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('W A S D')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: /Game page/ }).getAttribute('href')).toBe('/arcade/halo');
    expect(screen.getByRole('link', { name: /Multiplayer Lobby/ }).getAttribute('href')).toBe('/arcade/halo');
  });

  it('shows guests a sign-in spotlight for Halo', () => {
    renderLobby({ games: GAMES.filter((g) => g.kind !== 'web_bundle'), guest: true, signInHref: '/account?next=arcade' });
    expect(screen.getByRole('heading', { name: 'Halo: Combat Evolved' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in to play' }).getAttribute('href')).toBe('/account?next=arcade');
  });

  it('renders the Halo detail view with FPS controls and no Flash co-op host button', () => {
    const hub = rstrisHubFor(GAMES);
    const halo = GAMES.find((g) => g.id === 'halo-ce');
    render(
      <MemoryRouter>
        <ModeLobby
          games={GAMES}
          hub={hub}
          detail={halo}
          guest={false}
          canSignIn
          recipes={[]}
          coopRooms={[]}
        >
          <button type="button">Play Halo: Combat Evolved (OpenCE)</button>
        </ModeLobby>
      </MemoryRouter>,
    );

    expect(screen.getByText(/Xbox · WebGL 2/)).toBeTruthy();
    expect(screen.getByText('W A S D')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Host Co-op/i })).toBeNull();
  });

  it('includes TimeSplitters 2 in the Xbox spotlight picker linking to /arcade/ts2', () => {
    renderLobby();
    fireEvent.click(screen.getByRole('button', { name: 'TimeSplitters 2' }));
    expect(screen.getByRole('heading', { name: 'TimeSplitters 2' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open System Link Lobby/i }).getAttribute('href')).toBe('/arcade/ts2');
  });

  it('badges openbf as WebGPU without Co-op and links its own lobby', async () => {
    const openbf = { id: 'openbf', title: 'Star Wars: Battlefront (openbf)', kind: 'web_bundle', coop: false };
    renderLobby({ games: [openbf], hub: rstrisHubFor([openbf]) });
    const spotlight = screen.getByRole('heading', { name: openbf.title }).closest('section');
    expect(within(spotlight).queryByText(/Co-op/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Game info' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Xbox · WebGPU/)).toBeTruthy();
    expect(within(dialog).queryByText(/Co-op/)).toBeNull();
    expect(screen.getByRole('link', { name: /Multiplayer Lobby/ }).getAttribute('href')).toBe('/arcade/openbf');
  });

  it('keeps catalog empty and renders children when no package is installed yet', () => {
    render(
      <MemoryRouter>
        <ModeLobby games={[]} hub={null} detail={null} guest={false} canSignIn recipes={[]} coopRooms={[]}>
          <div>Install game package slot</div>
        </ModeLobby>
      </MemoryRouter>,
    );
    expect(screen.getByText('Install game package slot')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'TimeSplitters 2' })).toBeNull();
  });
});
