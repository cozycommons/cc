import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import MultiplayerLobbies from './MultiplayerLobbies.jsx';
import LauncherPage from './LauncherPage.jsx';
import { FPS_CONTROLS_STORAGE_KEY } from './fpsControls.js';

describe('Cozy Arcade dedicated pages (/arcade/lobbies and /arcade/launcher)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('renders PC & Tunnel, Browser Multiplayer, and Friends Servers on /arcade/lobbies', () => {
    render(
      <MemoryRouter initialEntries={['/arcade/lobbies']}>
        <MultiplayerLobbies />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Arcade sections' });
    expect(within(nav).getByRole('link', { name: 'Multiplayer & PC' }).getAttribute('aria-current')).toBe('page');

    expect(screen.getByRole('link', { name: 'Call of Duty: Modern Warfare Remastered (H1)' }).getAttribute('href')).toBe(
      '/arcade/h1',
    );
    expect(screen.getByRole('link', { name: 'Halo: Combat Evolved (OpenCE)' }).getAttribute('href')).toBe('/arcade/halo');
    expect(screen.getByRole('link', { name: 'Star Wars: Battlefront (OpenBF)' }).getAttribute('href')).toBe(
      '/arcade/openbf',
    );
    expect(screen.getByRole('link', { name: 'Minecraft Beta 1.7.3' }).getAttribute('href')).toBe('/arcade/minecraft');
    expect(screen.getByRole('link', { name: 'Open Launcher & Controls' }).getAttribute('href')).toBe('/arcade/launcher');
  });

  it('switches OS setup commands and persists shared FPS controls on /arcade/launcher', () => {
    render(
      <MemoryRouter initialEntries={['/arcade/launcher']}>
        <LauncherPage />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Arcade sections' });
    expect(within(nav).getByRole('link', { name: 'PC Launcher & Controls' }).getAttribute('aria-current')).toBe('page');

    // Default Windows tab, switch to macOS and Linux
    expect(screen.getByText('python sdk/cozy_launcher.py register')).toBeTruthy();
    const osGroup = screen.getByRole('group', { name: 'Operating system' });
    fireEvent.click(within(osGroup).getByRole('button', { name: 'macOS' }));
    expect(screen.getByText('python3 sdk/cozy_launcher.py register')).toBeTruthy();
    expect(screen.getByText(/CozyArcadeLauncher\.app/)).toBeTruthy();
    fireEvent.click(within(osGroup).getByRole('button', { name: 'Linux' }));
    expect(screen.getByText(/cozy-arcade-launcher\.desktop/)).toBeTruthy();

    // Pick a 1-click FPS preset and confirm persistence to localStorage
    const presetGroup = screen.getByRole('group', { name: 'FPS presets' });
    fireEvent.click(within(presetGroup).getByRole('button', { name: /Balanced Crisp/ }));
    expect(screen.getByLabelText('Mouse Sensitivity').value).toBe('3');
    expect(screen.getByLabelText('Field of View').value).toBe('90');

    const saved = JSON.parse(window.localStorage.getItem(FPS_CONTROLS_STORAGE_KEY));
    expect(saved.apply).toBe(true);
    expect(saved.sensitivity).toBe(3);
    expect(saved.fov).toBe(90);
    expect(saved.ads_mode).toBe('hold');

    // Links to H1 waiting room and pinned release
    expect(screen.getByRole('link', { name: 'Open Waiting Room' }).getAttribute('href')).toBe('/arcade/h1');
  });
});
