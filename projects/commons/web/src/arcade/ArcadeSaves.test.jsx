import React from 'react';
import {MemoryRouter} from 'react-router-dom';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const session = {user: {id: 'u-1'}, access_token: 'jwt'};
const supabase = {auth: {getSession: async () => ({data: {session}})}};
vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase})}));
vi.mock('./useArcadeSession.js', () => ({useArcadeSession: () => session}));
vi.mock('../api', () => ({getUrl: () => 'https://api.example.test'}));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => ({status: 'signed-in', user: {id: 'u-1'}, profile: {user_id: 'u-1', display_name: 'Ann'}}),
  signInToCommons: vi.fn(), signOutOfCommons: vi.fn(),
}));

import ArcadeSaves from './ArcadeSaves.jsx';

const save = (id, extra) => ({id, bytes: 131072, save_count: id, info: {trainer: 'Red', play_seconds: 45296}, source: 'device', held: false,
  current: false, created_at: `2026-12-2${id}T18:00:00+00:00`, ...extra});

let vault;
let saves;
let refuse;
let sent;
function open() {
  vi.stubGlobal('fetch', vi.fn(async (url, {method, body, headers}) => {
    const path = String(url).replace('https://api.example.test/arcade/vault', '');
    expect(headers.Authorization).toBe('Bearer jwt');
    if (method !== 'GET') sent.push([method, path, body]);
    if (refuse) return Response.json({detail: refuse}, {status: 507});
    if (path === '') return Response.json(vault);
    if (path === '/devices') {
      vault = {...vault, devices: [{id: 'd-1', label: 'iPhone', created_at: '2026-12-23T00:00:00Z', last_used_at: null}]};
      return Response.json({...vault.devices[0], token: 'cozysave_secret'}, {status: 201});
    }
    if (method === 'DELETE') vault = {...vault, devices: []};
    if (path.endsWith('/use')) {
      saves = saves.map(row => ({...row, held: false, current: path.includes(`/${row.id}/`)}));
      vault = {...vault, games: [{...vault.games[0], held: 0}]};
    }
    if (path === '/games/7/saves?before=1') return Response.json({saves: [save(0, {info: {blank: true}, created_at: '2026-12-01T18:00:00+00:00'})], more: false});
    if (path === '/games/7/saves' && method === 'GET') return Response.json({saves, more: true});
    return Response.json({ok: true, current: true});
  }));
  return render(<MemoryRouter initialEntries={['/arcade/saves']}><ArcadeSaves /></MemoryRouter>);
}

describe('Your saves', () => {
  beforeEach(() => {
    localStorage.clear();
    refuse = '';
    sent = [];
    saves = [save(3, {held: true}), save(2, {current: true}), save(1)];
    vault = {fridge: true, devices: [], games: [{id: 7, name: 'Radical Red', platform: 'Game Boy Advance', in_fridge: true,
      saved_at: '2026-12-22T18:00:00+00:00', play_ms: 7500000, held: 1}]};
  });

  it('explains how to add games when there are none', async () => {
    vault = {...vault, games: []};
    open();
    expect(await screen.findByText(/--app arcade --label roms/)).toBeTruthy();
  });

  it('shows every save and lets the player choose the one their devices load', async () => {
    open();
    expect(await screen.findByText(/2 h 5 min on your devices/)).toBeTruthy();
    expect(screen.getByText('1 on hold')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Show saves for Radical Red'}));
    const rows = () => screen.getAllByText('Trainer Red, 12 h 34 min played').map(text => within(text.closest('li')));
    await screen.findAllByText('Trainer Red, 12 h 34 min played');
    expect(rows()[0].getByText('On hold')).toBeTruthy();
    expect(rows()[0].getByRole('button', {name: /^Ignore/})).toBeTruthy();
    expect(rows()[1].getByText('Current')).toBeTruthy();
    expect(rows()[1].queryByRole('button', {name: /^Use/})).toBeNull();
    fireEvent.click(rows()[2].getByRole('button', {name: /^Use/}));
    await waitFor(() => expect(rows()[2].getByText('Current')).toBeTruthy());
    expect(sent).toEqual([['POST', '/games/7/saves/1/use', undefined]]);
    await waitFor(() => expect(screen.queryByText('1 on hold')).toBeNull());
  });

  it('reaches saves older than the first page', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Show saves for Radical Red'}));
    fireEvent.click(await screen.findByRole('button', {name: 'Show older saves'}));
    expect(await screen.findByText('Empty save')).toBeTruthy();
    expect(screen.queryByRole('button', {name: 'Show older saves'})).toBeNull();
  });

  it('uploads a save file and refuses one that cannot be a save', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Show saves for Radical Red'}));
    const input = await screen.findByLabelText('Upload a .sav file');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, {target: {files: [new File([new Uint8Array(1024 * 1024 + 1)], 'rom.gba')]}});
    expect((await screen.findByRole('alert')).textContent).toMatch(/too large/);
    expect(sent).toEqual([]);
    const file = new File(['save'], 'red.sav');
    fireEvent.change(input, {target: {files: [file]}});
    await waitFor(() => expect(sent).toEqual([['POST', '/games/7/saves', file]]));
    expect(await screen.findByText('Uploaded. Your devices load it next.')).toBeTruthy();
  });

  it('shows a new password once and removes a device after asking', async () => {
    open();
    fireEvent.change(await screen.findByLabelText('Device name'), {target: {value: ' iPhone '}});
    fireEvent.click(screen.getByRole('button', {name: 'Add device'}));
    const password = await screen.findByText('cozysave_secret');
    expect(password.hasAttribute('data-agent-secret')).toBe(true);
    expect(screen.getByText('https://api.example.test/arcade/vault/romm')).toBeTruthy();
    expect(sent).toEqual([['POST', '/devices', '{"label":"iPhone"}']]);
    fireEvent.click(screen.getByRole('button', {name: 'Done'}));
    expect(screen.queryByText('cozysave_secret')).toBeNull();
    fireEvent.click(screen.getByRole('button', {name: 'Remove iPhone'}));
    expect(sent).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', {name: 'Remove iPhone'}));
    await waitFor(() => expect(sent[1]).toEqual(['DELETE', '/devices/d-1', undefined]));
    await waitFor(() => expect(screen.queryByText(/Not used yet/)).toBeNull());
  });

  it('says what went wrong and tries again', async () => {
    refuse = 'Arcade is restarting.';
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Arcade is restarting.');
    refuse = '';
    fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
    expect(await screen.findByRole('heading', {name: 'Radical Red'})).toBeTruthy();
  });
});
