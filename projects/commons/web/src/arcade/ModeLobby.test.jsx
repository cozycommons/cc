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

  it('lists Black Ops 1 System Link lobby card and surfaces it in the Xbox spotlight', () => {
    renderLobby();
    const bo1Link = screen.getByRole('link', { name: 'Call of Duty: Black Ops (BO1)' });
    expect(bo1Link.getAttribute('href')).toBe('/arcade/bo1');
    expect(within(bo1Link).getByText(/Cozy Fridge/i)).toBeTruthy();
    expect(within(bo1Link).getByText(/ISO \+ TU11/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Call of Duty: Black Ops (BO1)' }));
    const spotlight = screen.getByRole('heading', { name: 'Call of Duty: Black Ops (BO1)' }).closest('section');
    expect(within(spotlight).getByRole('link', { name: /Open Lobby/i }).getAttribute('href')).toBe('/arcade/bo1');
    expect(within(spotlight).getAllByText(/bo1zm\.exe/i).length).toBeGreaterThan(0);
  });
});
