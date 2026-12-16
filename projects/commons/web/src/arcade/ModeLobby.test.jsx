import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import ModeLobby, { rstrisHubFor } from './ModeLobby.jsx';

const GAMES = [
  { id: 'sprint', title: 'Sprint', shell: true },
  { id: 'marathon', title: 'Marathon', shell: true },
  { id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true },
  { id: 'halo-ce', title: 'Halo: Combat Evolved (OpenCE)', kind: 'web_bundle', coop: true },
];

describe('ModeLobby Xbox Games section', () => {
  it('renders a dedicated Xbox Games section separate from Classic Games', () => {
    const hub = rstrisHubFor(GAMES);
    render(
      <MemoryRouter>
        <ModeLobby
          games={GAMES}
          hub={hub}
          detail={null}
          guest={false}
          canSignIn
          recipes={[]}
          coopRooms={[]}
        />
      </MemoryRouter>,
    );

    const classicHeading = screen.getByRole('heading', { name: /Classic Games/i });
    const xboxHeading = screen.getByRole('heading', { name: /Xbox Games/i });
    const classicSection = classicHeading.closest('section');
    const xboxSection = xboxHeading.closest('section');

    expect(within(classicSection).getByText('Boxhead 2Play Rooms')).toBeTruthy();
    expect(within(classicSection).queryByText('Halo: Combat Evolved (OpenCE)')).toBeNull();
    expect(within(xboxSection).getByText('Halo: Combat Evolved (OpenCE)')).toBeTruthy();
    expect(within(xboxSection).getByText('WebGL 2 · Co-op')).toBeTruthy();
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
});
