import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockIdentity = { status: 'signed-out', user: null, profile: null };
const mockCommonsRequest = vi.fn();

vi.mock('../components/commonsIdentity.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useCommonsIdentity: () => mockIdentity,
    commonsRequest: (...args) => mockCommonsRequest(...args),
  };
});

import LauncherPage from './LauncherPage.jsx';
import { FPS_CONTROLS_STORAGE_KEY } from './fpsControls.js';

describe('Cozy Launcher page', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockIdentity.status = 'signed-out';
    mockIdentity.user = null;
    mockIdentity.profile = null;
    mockCommonsRequest.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('switches OS setup commands and persists shared FPS controls on /arcade/launcher', () => {
    render(
      <MemoryRouter initialEntries={['/arcade/launcher']}>
        <LauncherPage />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Arcade sections' });
    expect(within(nav).getByRole('link', { name: 'Launcher' }).getAttribute('aria-current')).toBe('page');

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

    // Links to H1 and BO1 waiting rooms
    expect(screen.getByRole('link', { name: 'Open Lobby' }).getAttribute('href')).toBe('/arcade/h1');
    expect(screen.getByRole('link', { name: 'Open BO1 Lobby' }).getAttribute('href')).toBe('/arcade/bo1');
    expect(screen.getByText('Call of Duty: Black Ops (Desktop Native)')).toBeTruthy();
    expect(screen.getByText(/https:\/\/api\.cozycommons\.dev\/arcade\/bo1\/fridge/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mint Desktop Sync Token' })).toBeDisabled();
  });

  it('mints a short-lived bo1f. desktop sync token with data-agent-secret protection when signed in', async () => {
    mockIdentity.status = 'signed-in';
    mockIdentity.user = { id: 'u-1' };
    mockIdentity.profile = { display_name: 'Mason' };
    mockCommonsRequest.mockResolvedValueOnce({
      token: 'bo1f.secret_payload_example_123456.sig123456789012345678',
      expires_at: 1999999999,
      purpose: 'bo1-fridge-thaw',
    });

    render(
      <MemoryRouter initialEntries={['/arcade/launcher']}>
        <LauncherPage />
      </MemoryRouter>,
    );

    const panel = screen.getByTestId('launcher-bo1-desktop');
    const modeGroup = within(panel).getByRole('group', { name: 'Black Ops desktop mode' });
    fireEvent.click(within(modeGroup).getByRole('button', { name: 'Multiplayer' }));
    expect(within(panel).getByText(/--mode mp --map mp_nuked/)).toBeTruthy();

    fireEvent.click(within(panel).getByRole('button', { name: 'Mint Desktop Sync Token' }));
    await waitFor(() => expect(mockCommonsRequest).toHaveBeenCalledWith('/arcade/bo1/fridge/token', {
      method: 'POST',
      body: { ttl_seconds: 3600 },
    }));

    const tokenInput = await within(panel).findByLabelText('BO1 Fridge sync token');
    expect(tokenInput.getAttribute('data-agent-secret')).toBe('true');
    expect(tokenInput.type).toBe('password');
    expect(tokenInput.value).toBe('bo1f.secret_payload_example_123456.sig123456789012345678');

    // Sync command masks live token until revealed and marks the bar data-agent-secret.
    const cmdBar = panel.querySelector('.launcher-cmd-bar');
    expect(cmdBar.getAttribute('data-agent-secret')).toBe('true');
    expect(cmdBar.textContent).toContain('bo1f.••••••••');
    expect(cmdBar.textContent).not.toContain('secret_payload_example');

    fireEvent.click(within(panel).getByRole('button', { name: 'Reveal' }));
    expect(tokenInput.type).toBe('text');
    expect(cmdBar.textContent).toContain('https://api.cozycommons.dev/arcade/bo1/fridge');
    expect(cmdBar.textContent).toContain('bo1f.secret_payload_example_123456.sig123456789012345678');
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
