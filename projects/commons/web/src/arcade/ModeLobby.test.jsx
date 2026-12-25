import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ModeLobby from './ModeLobby.jsx';
import { rstrisHubFor } from './games.js';

const GAMES = [
  { id: 'sprint', title: 'Sprint', shell: true },
  { id: 'marathon', title: 'Marathon', shell: true },
  { id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true },
  { id: 'halo-ce', title: 'Halo: Combat Evolved (OpenCE)', kind: 'web_bundle', coop: true },
];

describe('ModeLobby', () => {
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

  it('launches any game in a series from the detail picker', () => {
    const onMode = vi.fn();
    const games = [
      { id: 'sprint', title: 'Sprint', shell: true },
      { id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true },
      { id: 'boxhead-zombie-wars', title: 'Boxhead: The Zombie Wars', kind: 'flash' },
    ];
    render(
      <MemoryRouter>
        <ModeLobby games={games} hub={rstrisHubFor(games)} detail={games[1]} guest={false} canSignIn
          recipes={[]} coopRooms={[]} onMode={onMode} />
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Arcade sections' });
    expect(within(nav).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/arcade', '/arcade/profile', '/arcade/saves', '/arcade/launcher']);
    const series = screen.getByRole('region', { name: 'Boxhead Series' });
    const card = within(series).getByText('Zombie Wars').closest('.portal-series-card');
    fireEvent.click(within(card).getByRole('button', { name: 'Play Zombie Wars' }));
    expect(onMode).toHaveBeenCalledWith('boxhead-zombie-wars');
  });

  it('offers the mw2 bundle as Modern Warfare 2 under More games', () => {
    const games = [...GAMES, { id: 'mw2', title: 'Call of Duty: Modern Warfare 3 (iw4L)', kind: 'web_bundle', thumb_url: '/mw3.png' }];
    render(
      <MemoryRouter>
        <ModeLobby games={games} hub={rstrisHubFor(games)} detail={games[2]} guest={false} canSignIn recipes={[]} coopRooms={[]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /Modern Warfare 2$/ }).getAttribute('href')).toBe('/arcade/mw2');
    expect(screen.queryByText(/Modern Warfare 3/)).toBeNull();
    expect(document.querySelector('img[src*="mw3.png"]')).toBeNull();
  });

  it('shows each series once under More games, and leaves out the one already on the page', () => {
    const games = [
      ...GAMES,
      { id: 'boxhead-zombie-wars', title: 'Boxhead: The Zombie Wars', kind: 'flash' },
      { id: 'bejeweled-blitz', title: 'Bejeweled Blitz', kind: 'web_bundle', thumb_url: '/blitz.png' },
      { id: 'bejeweled-2', title: 'Bejeweled 2', kind: 'web_bundle', thumb_url: '/two.png' },
    ];
    const more = (detail) => {
      const { unmount } = render(
        <MemoryRouter>
          <ModeLobby games={games} hub={rstrisHubFor(games)} detail={games.find((game) => game.id === detail)} guest={false} canSignIn recipes={[]} coopRooms={[]} />
        </MemoryRouter>,
      );
      const links = [...document.querySelectorAll('.portal-related a')].map((link) => [link.textContent, link.getAttribute('href')]);
      const covers = [...document.querySelectorAll('.portal-related img')].map((image) => image.getAttribute('src'));
      unmount();
      return { links, covers };
    };
    const boxhead = ['Boxhead', '/arcade?game=boxhead'];
    const bejeweled = ['Bejeweled', '/arcade?game=bejeweled'];
    const fromHalo = more('halo-ce');
    expect(fromHalo.links).toEqual([['Tetris Friends', '/arcade?game=rstris'], boxhead, bejeweled]);
    expect(fromHalo.covers).toEqual([expect.stringContaining('/two.png')]);
    const fromBoxhead = more('boxhead-2play').links;
    expect(fromBoxhead).toContainEqual(bejeweled);
    expect(fromBoxhead.filter(([title]) => title.startsWith('Boxhead'))).toEqual([]);
  });
});
