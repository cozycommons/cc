import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import LauncherPage from './LauncherPage.jsx';
import { FPS_CONTROLS_STORAGE_KEY } from './fpsControls.js';

describe('Cozy Launcher page', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('switches OS setup commands and persists shared FPS controls on /arcade/launcher', () => {
    render(
      <MemoryRouter initialEntries={['/arcade/launcher']}>
        <LauncherPage />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Arcade sections' });
    expect(within(nav).getByRole('link', { name: 'Cozy Launcher' }).getAttribute('aria-current')).toBe('page');

    // Default Windows tab, switch to macOS and Linux
    expect(screen.getByText('python sdk/cozy_launcher.py register')).toBeTruthy();
    const osGroup = screen.getByRole('group', { name: 'Operating system' });
    fireEvent.click(within(osGroup).getByRole('button', { name: 'macOS' }));
    expect(screen.getByText('python3 sdk/cozy_launcher.py register')).toBeTruthy();
    expect(screen.getByText(/~\/Applications/)).toBeTruthy();
    fireEvent.click(within(osGroup).getByRole('button', { name: 'Linux' }));
    expect(screen.getByText(/desktop entry/)).toBeTruthy();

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

    // Links to H1 waiting room
    expect(screen.getByRole('link', { name: 'Open Lobby' }).getAttribute('href')).toBe('/arcade/h1');
  });

  it('keeps arcade drawers above the account slot and restores list markers under Tailwind preflight', () => {
    const dir = resolve('src/arcade');
    const arcadeCss = readFileSync(resolve(dir, 'arcade.css'), 'utf8');
    const signInCss = readFileSync(resolve(dir, 'arcade-sign-in.css'), 'utf8');
    const mcCss = readFileSync(resolve(dir, 'minecraft-lobby.css'), 'utf8');
    const kidsCss = readFileSync(resolve(dir, 'kids-arcade.css'), 'utf8');

    const drawerZ = Number(arcadeCss.match(/\.arcade-drawer\{[^}]*z-index:(\d+)/)?.[1]);
    const accountZ = Number(signInCss.match(/\.arcade-account-slot\{[^}]*z-index:(\d+)/)?.[1]);
    expect(drawerZ).toBeGreaterThan(accountZ);

    expect(mcCss).toMatch(/\.mc-steps\s*\{[^}]*list-style:\s*decimal/);
    expect(mcCss).toMatch(/\.mc-perks-list\s*\{[^}]*list-style:\s*disc/);
    expect(kidsCss).toMatch(/\.kids-checklist\s*\{[^}]*list-style:\s*decimal/);
  });
});
