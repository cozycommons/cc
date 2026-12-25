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

import ArcadeSaves, {formatBytes, relativeWhen} from './ArcadeSaves.jsx';

// jsdom has no Blob.arrayBuffer.
File.prototype.arrayBuffer ??= function read() {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsArrayBuffer(this);
  });
};

const save = (id, extra) => ({id, bytes: 131072, save_count: id, info: {trainer: 'Red', play_seconds: 45296}, source: 'device', held: false,
  current: false, created_at: `2026-12-2${id}T18:00:00+00:00`, ...extra});

let vault;
let saves;
let refuse;
let sent;
let dropped;
let installed;
function open() {
  vi.stubGlobal('fetch', vi.fn(async (url, {method, body, headers}) => {
    const path = String(url).replace('https://api.example.test/arcade/vault', '');
    expect(headers.Authorization).toBe('Bearer jwt');
    if (path.endsWith('/arcade/package')) return Response.json({installed: true, games: installed});
    if (method !== 'GET') sent.push([method, path, body]);
    if (method === 'PUT' && dropped-- > 0) throw new TypeError('Load failed');
    if (path.endsWith('/arcade/sessions') && !refuse) return Response.json(
      {kind: 'web_bundle', game: 'handheld', launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok'});
    if (refuse) return Response.json({detail: refuse}, {status: 507});
    if (path === '') return Response.json(vault);
    if (path === '/devices') {
      vault = {...vault, devices: [{id: 'd-1', label: 'iPhone', created_at: '2026-12-23T00:00:00Z', last_used_at: null}]};
      return Response.json({...vault.devices[0], token: 'cozysave_secret'}, {status: 201});
    }
    if (method === 'DELETE' && path.startsWith('/devices')) vault = {...vault, devices: []};
    if (path.endsWith('/use')) {
      saves = saves.map(row => ({...row, held: false, current: path.includes(`/${row.id}/`)}));
      vault = {...vault, games: vault.games.map(game => (game.id === 7 ? {...game, held: 0} : game))};
    }
    if (path.endsWith('/dismiss')) {
      saves = saves.map(row => (path.includes(`/${row.id}/`) ? {...row, held: false} : row));
      vault = {...vault, games: vault.games.map(game => (game.id === 7 ? {...game, held: 0} : game))};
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
    dropped = 0;
    installed = [{id: 'halo-ce', kind: 'web_bundle'}];
    saves = [save(3, {held: true}), save(2, {current: true}), save(1)];
    vault = {fridge: true, devices: [], games: [{id: 7, name: 'Radical Red', platform: 'Game Boy Advance', available: true, uploaded: true,
      saved_at: '2026-12-22T18:00:00+00:00', play_ms: 7500000, held: 1}]};
  });

  it('hides Play until the player is installed', async () => {
    open();
    await screen.findByRole('heading', {name: 'Radical Red'});
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/arcade/package'))).toBe(true));
    expect(screen.queryByRole('button', {name: /^Play/})).toBeNull();
    expect(screen.queryByText(/in the Game Boy & DS player/)).toBeNull();
  });

  it('opens the game in the browser with its save', async () => {
    installed = [{id: 'handheld', kind: 'web_bundle'}];
    vault = {...vault, games: [...vault.games, {...vault.games[0], id: 8, name: 'Gone', available: false}]};
    const assign = vi.fn();
    vi.stubGlobal('location', {...window.location, assign});
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Play Radical Red'}));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    vi.unstubAllGlobals();
    expect(screen.queryByRole('button', {name: 'Play Gone'})).toBeNull();
    expect(sent).toEqual([['POST', 'https://api.example.test/arcade/sessions', '{"game":"handheld"}']]);
    const [page, hash] = assign.mock.calls[0][0].split('#');
    expect(page).toBe('https://play.example.test/arcade/w/wl.tok/');
    expect(Object.fromEntries(new URLSearchParams(hash))).toEqual({profile: 'wp.tok', game: '7',
      fridge_api: '/arcade/w/wl.tok/arcade/handheld/fridge', vault_api: '/arcade/w/wl.tok/arcade/handheld/vault'});
  });

  it('says so when the player cannot open', async () => {
    installed = [{id: 'handheld', kind: 'web_bundle'}];
    open();
    const play = await screen.findByRole('button', {name: 'Play Radical Red'});
    refuse = 'Arcade is restarting.';
    fireEvent.click(play);
    expect((await screen.findByRole('alert')).textContent).toBe('Arcade is restarting.');
    expect(play).toBeEnabled();
  });

  it('takes a DS game up to 32 MB and says where a larger one can come from', async () => {
    open();
    const large = new File(['x'], 'big.nds');
    Object.defineProperty(large, 'size', {value: 32 * 1024 * 1024 + 1});
    fireEvent.change(await screen.findByLabelText(/^Game file/), {target: {files: [large]}});
    fireEvent.click(screen.getByRole('button', {name: 'Add game'}));
    expect((await screen.findByRole('alert')).textContent).toMatch(/up to 32 MB.*your own Cozy Fridge/);
    fireEvent.change(screen.getByLabelText(/^Game file/), {target: {files: [new File(['DS'], 'Small.NDS')]}});
    fireEvent.click(screen.getByRole('button', {name: 'Add game'}));
    expect(await screen.findByText('Small is ready to download in Manic EMU.')).toBeTruthy();
    expect(JSON.parse(sent.at(-1)[2]).name).toBe('Small.nds');
  });

  it('sends a game in parts, trying a part again when the connection drops', async () => {
    vault = {...vault, games: []};
    open();
    expect(await screen.findByText(/No games yet/)).toBeTruthy();
    const file = new File([new Uint8Array(2 * 1024 * 1024 + 5).fill(7)], 'Red Hack.GBA');
    fireEvent.change(screen.getByLabelText(/^Game file/), {target: {files: [file]}});
    dropped = 1;
    fireEvent.click(screen.getByRole('button', {name: 'Add game'}));
    expect(await screen.findByText('Red Hack is ready to download in Manic EMU.', {}, {timeout: 4000})).toBeTruthy();
    const parts = sent.filter(([method]) => method === 'PUT');
    expect(parts.map(([, path, body]) => [path.split('=')[1], body.length])).toEqual([['0', 2097152], ['0', 2097152], ['2097152', 5]]);
    const finish = JSON.parse(sent.at(-1)[2]);
    expect(finish.name).toBe('Red Hack.gba');
    expect(parts[0][1]).toContain(finish.upload_id);
    expect(finish.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('names a patched game after its patch and never sends one that does not fit', async () => {
    open();
    fireEvent.change(await screen.findByLabelText(/^Game file/), {target: {files: [new File(['hello'], 'clean.gba')]}});
    fireEvent.change(screen.getByLabelText(/^Patch/), {target: {files: [new File(['not a patch'], 'radical.ups')]}});
    fireEvent.click(screen.getByRole('button', {name: 'Add game'}));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Choose a .ups/);
    expect(sent).toEqual([]);
    const patch = new Uint8Array([...'PATCH'].map(letter => letter.charCodeAt(0)).concat([0, 0, 0, 0, 1, 74], [69, 79, 70]));
    fireEvent.change(screen.getByLabelText(/^Patch/), {target: {files: [new File([patch], 'radical.ips')]}});
    fireEvent.click(screen.getByRole('button', {name: 'Add game'}));
    expect(await screen.findByText(/^radical is ready.*cannot be checked/)).toBeTruthy();
    expect(new TextDecoder().decode(sent[0][2])).toBe('Jello');
  });

  it('removes a game file only after asking', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Show saves for Radical Red'}));
    fireEvent.click(await screen.findByRole('button', {name: 'Remove the game file for Radical Red'}));
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByRole('button', {name: 'Remove game file'}));
    await waitFor(() => expect(sent).toEqual([['DELETE', '/games/7/rom', undefined]]));
  });

  it('shows every save with size and confirms before switching or ignoring a save', async () => {
    open();
    expect(await screen.findByText(/2 h 5 min on your devices/)).toBeTruthy();
    expect(screen.getByText('1 on hold')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Show saves for Radical Red'}));
    const rows = () => screen.getAllByText('Trainer Red, 12 h 34 min played').map(text => within(text.closest('li')));
    await screen.findAllByText('Trainer Red, 12 h 34 min played');
    expect(rows()[0].getByText('On hold')).toBeTruthy();
    expect(rows()[0].getByText('128 KB')).toBeTruthy();
    expect(rows()[0].getByRole('button', {name: /^Ignore/})).toBeTruthy();
    expect(rows()[1].getByText('Current')).toBeTruthy();
    expect(rows()[1].queryByRole('button', {name: /^Use/})).toBeNull();

    // First click opens inline confirmation guard (data-agent-confirm) without overwriting
    fireEvent.click(rows()[2].getByRole('button', {name: /^Use/}));
    expect(sent).toEqual([]);
    const guard = rows()[2].getByText('Use this save instead? Your current save stays in the list.').closest('[data-agent-confirm]');
    expect(guard).toBeTruthy();
    fireEvent.click(rows()[2].getByRole('button', {name: 'Cancel'}));
    expect(sent).toEqual([]);

    // Confirming switches to the selected save
    fireEvent.click(rows()[2].getByRole('button', {name: /^Use/}));
    fireEvent.click(rows()[2].getByRole('button', {name: /^Confirm using/}));
    await waitFor(() => expect(rows()[2].getByText('Current')).toBeTruthy());
    expect(sent).toEqual([['POST', '/games/7/saves/1/use', undefined]]);
    await waitFor(() => expect(screen.queryByText('1 on hold')).toBeNull());
  });

  it('auto-resets the On hold filter back to All after ignoring the last held save', async () => {
    vault = {
      ...vault,
      games: [
        vault.games[0],
        {id: 8, name: 'HeartGold', platform: 'Nintendo DS', available: true, uploaded: false, saved_at: '2026-12-20T18:00:00Z', play_ms: 0, held: 0},
      ],
    };
    open();
    await screen.findByRole('heading', {name: 'Radical Red'});
    const pills = () => within(screen.getByRole('group', {name: 'Filter saves by platform'}));
    fireEvent.click(pills().getByRole('button', {name: 'On hold'}));
    expect(pills().getByRole('button', {name: 'On hold'})).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('heading', {name: 'HeartGold'})).toBeNull();

    fireEvent.click(screen.getByRole('button', {name: 'Show saves for Radical Red'}));
    const heldRow = () => within(screen.getAllByText('Trainer Red, 12 h 34 min played')[0].closest('li'));
    await screen.findAllByText('Trainer Red, 12 h 34 min played');
    fireEvent.click(heldRow().getByRole('button', {name: /^Ignore/}));
    fireEvent.click(heldRow().getByRole('button', {name: /^Confirm ignoring/}));

    await waitFor(() => expect(screen.getByRole('heading', {name: 'HeartGold'})).toBeTruthy());
    expect(screen.getByRole('heading', {name: 'Radical Red'})).toBeTruthy();
    expect(screen.queryByText('No saved games match your filter.')).toBeNull();
    expect(pills().getByRole('button', {name: 'All'})).toHaveAttribute('aria-pressed', 'true');
    expect(pills().queryByRole('button', {name: 'On hold'})).toBeNull();
  });

  it('filters saved games by search text and platform, and formats bytes and relative times', async () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(131072)).toBe('128 KB');
    expect(formatBytes(1572864)).toBe('1.5 MB');
    const now = Date.parse('2026-12-25T18:00:00Z');
    expect(relativeWhen('2026-12-25T17:59:30Z', now)).toBe('Just now');
    expect(relativeWhen('2026-12-25T15:00:00Z', now)).toBe('3 hours ago');
    expect(relativeWhen('2026-12-24T12:00:00Z', now)).toBe('Yesterday');
    expect(relativeWhen('2026-12-20T18:00:00Z', now)).toBe('5 days ago');

    vault = {
      ...vault,
      games: [
        vault.games[0],
        {id: 8, name: 'HeartGold', platform: 'Nintendo DS', available: true, uploaded: false, saved_at: '2026-12-20T18:00:00Z', play_ms: 0, held: 0},
      ],
    };
    open();
    await screen.findByRole('heading', {name: 'Radical Red'});
    expect(screen.getByRole('heading', {name: 'HeartGold'})).toBeTruthy();

    const search = screen.getByRole('searchbox', {name: 'Filter saved games'});
    fireEvent.change(search, {target: {value: 'heart'}});
    expect(screen.queryByRole('heading', {name: 'Radical Red'})).toBeNull();
    expect(screen.getByRole('heading', {name: 'HeartGold'})).toBeTruthy();

    fireEvent.change(search, {target: {value: 'missing'}});
    expect(screen.getByText('No saved games match your filter.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Clear filter'}));
    expect(screen.getByRole('heading', {name: 'Radical Red'})).toBeTruthy();

    const platforms = within(screen.getByRole('group', {name: 'Filter saves by platform'}));
    fireEvent.click(platforms.getByRole('button', {name: 'On hold'}));
    expect(screen.getByRole('heading', {name: 'Radical Red'})).toBeTruthy();
    expect(screen.queryByRole('heading', {name: 'HeartGold'})).toBeNull();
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
