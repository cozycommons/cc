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
    expect(screen.getByRole('link', { name: 'Play now' }).getAttribute('href')).toBe('/arcade/halo?play=1');
    expect(onMode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Game info' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('W A S D')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: /Game page/ }).getAttribute('href')).toBe('/arcade/halo');
    expect(screen.getByRole('link', { name: /Multiplayer Lobby/ }).getAttribute('href')).toBe('/arcade/halo');
  });

  it('launches Modern Warfare 3 from the spotlight through the shared web bundle session', () => {
    const onMode = vi.fn();
    const mw2 = { id: 'mw2', title: 'Call of Duty: Modern Warfare 3', kind: 'web_bundle', group: 'Xbox Games' };
    renderLobby({ games: [...GAMES.filter((g) => g.kind !== 'web_bundle'), mw2], onMode });
    expect(screen.getByRole('heading', { name: 'Call of Duty: Modern Warfare 3' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play now' }));
    expect(onMode).toHaveBeenCalledWith('mw2');
  });

  it('gives every Call of Duty game its own cover, from the package or drawn', () => {
    const covers = { bo1: '/arcade/v/abc/assets/thumbs/bo1.jpg', h1: '/arcade/v/abc/assets/thumbs/h1.jpg', mw2: '/arcade/v/abc/assets/thumbs/mw2.jpg' };
    const guest = { games: GAMES.filter((g) => g.kind !== 'web_bundle'), guest: true };
    const art = (root, id) => root.querySelector(`.portal-spot-picker [data-mode="${id}"], .portal-catalog [data-mode="${id}"]`);

    const packaged = renderLobby({ ...guest, covers });
    for (const id of ['bo1', 'h1', 'mw2']) {
      expect(art(packaged.container, id).querySelector('img').getAttribute('src')).toMatch(new RegExp(`${covers[id]}$`));
    }
    packaged.unmount();

    const drawn = renderLobby(guest);
    const scenes = ['bo1', 'h1', 'mw2'].map((id) => art(drawn.container, id).querySelector('svg').innerHTML);
    expect(new Set(scenes).size).toBe(3);
  });

  it('shows guests a sign-in spotlight for Halo and Battlefront', () => {
    renderLobby({ games: GAMES.filter((g) => g.kind !== 'web_bundle'), guest: true });
    expect(screen.getByRole('heading', { name: 'Halo: Combat Evolved' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in to play' }).getAttribute('href')).toBe('/account?next=%2F');
    const picker = screen.getByRole('navigation', { name: 'Xbox Games' });
    fireEvent.click(within(picker).getByRole('button', { name: /Star Wars: Battlefront/ }));
    expect(screen.getByRole('heading', { name: 'Star Wars: Battlefront (openbf)' })).toBeTruthy();
  });

  it('features the game a guest asked for and puts its sign-in above everything else', () => {
    renderLobby({ games: GAMES.filter((g) => g.kind !== 'web_bundle'), guest: true, featured: 'mw2', guestSeat: <p>Sign in gate</p> });
    const spotlight = screen.getByRole('region', { name: 'Call of Duty: Modern Warfare 3' });
    const gate = screen.getByText('Sign in gate');
    expect(gate.compareDocumentPosition(spotlight) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps launch controls disabled and hides empty rail panels until the account is ready', () => {
    renderLobby({ ready: false });
    expect(screen.getByRole('button', { name: 'Play now' }).disabled).toBe(true);
    expect(screen.queryByRole('heading', { name: /Live Co-op Rooms/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: /Mods & Previews/ })).toBeNull();
    expect(screen.getAllByText('Touch').length).toBeGreaterThan(0);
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

  it('badges openbf as WebGPU without Co-op and links its own lobby and direct play', async () => {
    const openbf = { id: 'openbf', title: 'Star Wars: Battlefront (openbf)', kind: 'web_bundle', coop: false };
    renderLobby({ games: [openbf], hub: rstrisHubFor([openbf]) });
    const spotlight = screen.getByRole('heading', { name: openbf.title }).closest('section');
    expect(within(spotlight).queryByText(/Co-op/)).toBeNull();
    expect(within(spotlight).getByRole('link', { name: 'Play now' }).getAttribute('href')).toBe('/arcade/openbf?play=1');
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

  it('filters Classic Games by category and lets players launch any Boxhead Series game from the detail picker', () => {
    const onMode = vi.fn();
    const multiGames = [
      { id: 'sprint', title: 'Sprint', shell: true },
      { id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash' },
      { id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true },
      { id: 'boxhead-zombie-wars', title: 'Boxhead: The Zombie Wars', kind: 'flash' },
    ];
    const hub = rstrisHubFor(multiGames);
    const { rerender } = render(
      <MemoryRouter>
        <ModeLobby games={multiGames} hub={hub} detail={null} guest={false} canSignIn
          recipes={[]} coopRooms={[]} onMode={onMode} />
      </MemoryRouter>,
    );
    const filterGroup = screen.getByRole('group', { name: 'Filter games' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: 'Boxhead' }));
    const shelf = screen.getByRole('region', { name: /Classic Games/i });
    expect(within(shelf).getByText('Boxhead 2Play Rooms')).toBeTruthy();
    expect(within(shelf).getByText('Boxhead: The Zombie Wars')).toBeTruthy();
    expect(within(shelf).queryByText('Armor Mayhem')).toBeNull();

    rerender(
      <MemoryRouter>
        <ModeLobby games={multiGames} hub={hub} detail={multiGames[2]} guest={false} canSignIn
          recipes={[]} coopRooms={[]} onMode={onMode} />
      </MemoryRouter>,
    );
    const series = screen.getByRole('region', { name: /Boxhead Series/i });
    const zwCard = within(series).getByText('Zombie Wars').closest('.portal-series-card');
    fireEvent.click(within(zwCard).getByRole('button', { name: 'Play' }));
    expect(onMode).toHaveBeenCalledWith('boxhead-zombie-wars');
  });

  it('links to MWR, features it as a New Release in the spotlight, and renders section tabs', () => {
    renderLobby();
    const h1Link = screen.getByRole('link', { name: 'MWR' });
    expect(h1Link.getAttribute('href')).toBe('/arcade/h1');
    const nav = screen.getByRole('navigation', { name: 'Arcade sections' });
    expect(within(nav).getByRole('link', { name: 'All Games' }).getAttribute('href')).toBe('/arcade');
    expect(within(nav).getByRole('link', { name: 'Multiplayer' }).getAttribute('href')).toBe('/arcade/lobbies');
    expect(within(nav).getByRole('link', { name: 'Cozy Launcher' }).getAttribute('href')).toBe('/arcade/launcher');

    // Clicking the New Release tile in the top spotlight switches the hero to MWR.
    const picker = screen.getByRole('navigation', { name: 'Xbox Games' });
    fireEvent.click(within(picker).getByRole('button', { name: /MWR/ }));
    const spotlight = screen.getByRole('heading', { name: 'MWR' }).closest('section');
    expect(within(spotlight).getByText(/New Release · Cozy Launcher/)).toBeTruthy();
    expect(within(spotlight).getByRole('link', { name: 'Open Lobby' }).getAttribute('href')).toBe('/arcade/h1');
    expect(within(spotlight).getByRole('link', { name: 'Cozy Launcher Setup' }).getAttribute('href')).toBe('/arcade/launcher');
  });

  it('keeps Kids group games out of Classic Games and Xbox Spotlight and places Classic Games web_bundles in Classic Games', () => {
    const mixed = [
      ...GAMES,
      { id: 'bejeweled-blitz', title: 'Bejeweled Blitz', kind: 'web_bundle', group: 'Classic Games' },
      { id: 'bubble-meadow', title: 'Bubble Meadow', kind: 'web_bundle', group: 'Kids' },
      { id: 'silly-toy', title: 'Silly Toy', kind: 'flash', group: 'Kids' },
    ];
    renderLobby({ games: mixed, hub: rstrisHubFor(mixed) });
    const classicSection = screen.getByRole('heading', { name: /Classic Games/i }).closest('section');
    expect(within(classicSection).getByText('Bejeweled Blitz')).toBeTruthy();
    expect(within(classicSection).queryByText('Bubble Meadow')).toBeNull();
    expect(within(classicSection).queryByText('Silly Toy')).toBeNull();
    expect(screen.getByRole('link', { name: /Cozy Kids \(2\)/i }).getAttribute('href')).toBe('/arcade/kids');
  });

  it('renders config-driven Hosted Worlds and invokes onLaunchExternal when clicked', () => {
    const onLaunchExternal = vi.fn();
    renderLobby({
      externalServices: [
        { id: 'world-one', title: 'World One', group: 'Social Classics', description: 'Persistent self-hosted world.', sso_enabled: true },
      ],
      onLaunchExternal,
    });
    const worlds = screen.getByRole('heading', { name: /Hosted Worlds/i }).closest('section');
    fireEvent.click(within(worlds).getByRole('button', { name: 'World One' }));
    expect(onLaunchExternal).toHaveBeenCalledWith('world-one');
  });
});
