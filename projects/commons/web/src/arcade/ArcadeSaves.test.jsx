import React from 'react';
import {MemoryRouter} from 'react-router-dom';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

let session = {user: {id: 'u-1'}, access_token: 'jwt'};
const supabase = {auth: {getSession: async () => ({data: {session}})}};
vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase})}));
vi.mock('./useArcadeSession.js', () => ({useArcadeSession: () => session}));
vi.mock('../api', () => ({getUrl: () => 'https://api.example.test'}));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => ({status: 'signed-in', user: {id: 'u-1'}, profile: {user_id: 'u-1', display_name: 'Ann'}}),
  signInToCommons: vi.fn(), signOutOfCommons: vi.fn(),
}));

import ArcadeSaves, {inlineRelative, relativeWhen, saveDate} from './ArcadeSaves.jsx';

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
let covers;
function open() {
  vi.stubGlobal('fetch', vi.fn(async (url, {method, body, headers}) => {
    const path = String(url).replace('https://api.example.test/arcade/vault', '');
    expect(headers.Authorization).toBe('Bearer jwt');
    if (path.endsWith('/arcade/package')) return Response.json({installed: true, games: installed});
    if (method !== 'GET') sent.push([method, path, body]);
    if (method === 'PUT' && dropped-- > 0) throw new TypeError('Load failed');
    if (path.endsWith('/arcade/sessions') && !refuse) return Response.json(
      {kind: 'web_bundle', game: JSON.parse(body).game, launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok'});
    if (refuse) return Response.json({detail: refuse}, {status: 507});
    if (path === '') return Response.json(vault);
    if (path.endsWith('/cover')) return covers.shift()?.() ?? new Response('png');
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
    if (path === '/games' && method === 'POST') {
      const {name} = JSON.parse(body);
      const id = 20;
      const platform = name.endsWith('.nds') ? 'Nintendo DS' : 'Game Boy Advance';
      vault = {...vault, games: [...vault.games, {id, name: name.replace(/\.[^.]*$/, ''), platform, cartridge_code: 'HB01',
        available: true, uploaded: true, saved_at: null, play_ms: 0, held: 0}]};
      return Response.json({id}, {status: 201});
    }
    if (path.endsWith('/saves/carry-over') && method === 'POST') {
      const targetId = Number(path.split('/')[2]);
      vault = {...vault, games: vault.games.map(item => (item.id === targetId ? {...item, saved_at: '2026-12-24T18:00:00+00:00'} : item))};
      return Response.json({id: 99, current: true, copied: true});
    }
    return Response.json({ok: true, current: true});
  }));
  return render(<MemoryRouter initialEntries={['/arcade/saves']}><ArcadeSaves /></MemoryRouter>);
}

describe('Your saves', () => {
  beforeEach(() => {
    session = {user: {id: 'u-1'}, access_token: 'jwt'};
    localStorage.clear();
    refuse = '';
    sent = [];
    dropped = 0;
    covers = [];
    installed = [{id: 'halo-ce', kind: 'web_bundle'}];
    saves = [save(3, {held: true}), save(2, {current: true}), save(1)];
    vault = {fridge: true, devices: [], games: [{id: 7, name: 'Radical Red', platform: 'Game Boy Advance', available: true, uploaded: true,
      saved_at: '2026-12-22T18:00:00+00:00', play_ms: 7500000, held: 1}]};
  });

  it('shows the picture from Fridge, and waits while it is fetched', async () => {
    const {container} = open();
    await screen.findByText('Radical Red');
    expect(container.querySelector('.saves-cover')).toBeNull();
    cleanup();

    vi.useFakeTimers({shouldAdvanceTime: true});
    URL.createObjectURL = vi.fn(() => 'blob:cover');
    URL.revokeObjectURL = vi.fn();
    try {
      covers = [() => Response.json({error: {code: 'thawing'}}, {status: 503})];
      vault.games = [{...vault.games[0], cover: 'abc'}, {...vault.games[0], id: 8, name: 'Crystal', cover: null}];
      const page = open();
      await screen.findByText('Crystal');
      expect(page.container.querySelectorAll('.saves-cover')).toHaveLength(2);
      await vi.waitFor(() => expect(covers).toHaveLength(0));
      expect(page.container.querySelector('.saves-cover img')).toBeNull();
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(page.container.querySelectorAll('.saves-cover img')).toHaveLength(1));
      expect(page.container.querySelector('.saves-cover img').getAttribute('src')).toBe('blob:cover');
      page.unmount();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:cover');
    } finally {
      vi.useRealTimers();
      delete URL.createObjectURL;
      delete URL.revokeObjectURL;
    }
  });

  it('hides Play until the player is installed', async () => {
    open();
    await screen.findByRole('heading', {name: 'Radical Red'});
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/arcade/package'))).toBe(true));
    expect(screen.queryByRole('button', {name: /^Play/})).toBeNull();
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

  it('opens Pokémon progress in its own game and never offers cartridge tools', async () => {
    installed = [{id: 'pokemon-gen1', kind: 'web_bundle'}];
    vault = {...vault, games: [vault.games[0], {...vault.games[0], name: 'Pokémon FireRed', platform: 'Cozy Arcade', player: 'pokemon-gen1', uploaded: false}]};
    vault.games[0] = {...vault.games[0], id: 8};
    const assign = vi.fn();
    vi.stubGlobal('location', {...window.location, assign});
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Play Pokémon FireRed'}));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    vi.unstubAllGlobals();
    expect(screen.queryByRole('button', {name: 'Play Radical Red'})).toBeNull();
    expect(sent).toEqual([['POST', 'https://api.example.test/arcade/sessions', '{"game":"pokemon-gen1"}']]);
    const hash = new URLSearchParams(assign.mock.calls[0][0].split('#')[1]);
    expect(hash.get('vault_api')).toBe('/arcade/w/wl.tok/arcade/pokemon-gen1/vault');
    expect(hash.has('game')).toBe(false);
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
    fireEvent.click(await screen.findByRole('button', {name: 'Add a game'}));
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
    fireEvent.click(await screen.findByRole('button', {name: 'Add a game'}));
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
    fireEvent.click(await screen.findByRole('button', {name: 'Upload, copy or remove'}));
    fireEvent.click(screen.getByRole('button', {name: 'Remove the game file for Radical Red'}));
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByRole('button', {name: 'Remove game file'}));
    await waitFor(() => expect(sent).toEqual([['DELETE', '/games/7/rom', undefined]]));
  });

  it('shows every save, keeps extras behind More, and confirms before switching or ignoring a save', async () => {
    open();
    expect(await screen.findByText('1 on hold')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Show saves for Radical Red'}));
    const rows = () => screen.getAllByText('Trainer Red, 12 h 34 min played').map(text => within(text.closest('li')));
    await screen.findAllByText('Trainer Red, 12 h 34 min played');
    expect(rows()[0].getByText('On hold')).toBeTruthy();
    expect(rows()[0].queryByRole('button', {name: /^Download/})).toBeNull();
    fireEvent.click(rows()[0].getByRole('button', {name: /^More options/}));
    expect(rows()[0].getByRole('button', {name: /^Download/})).toBeTruthy();
    expect(rows()[0].getByRole('button', {name: /^Ignore/})).toBeTruthy();
    expect(rows()[1].getByText('Current')).toBeTruthy();
    expect(rows()[1].queryByRole('button', {name: /^Use/})).toBeNull();

    // First click opens inline confirmation; data-agent-confirm sits only on the confirm button (#3)
    fireEvent.click(rows()[2].getByRole('button', {name: /^Use/}));
    expect(sent).toEqual([]);
    const confirmUse = rows()[2].getByRole('button', {name: /^Confirm using/});
    const cancelUse = rows()[2].getByRole('button', {name: 'Cancel'});
    expect(confirmUse.getAttribute('data-agent-confirm')).toBeTruthy();
    expect(cancelUse.closest('[data-agent-confirm]')).toBeNull();
    expect(document.activeElement).toBe(cancelUse);
    fireEvent.click(cancelUse);
    expect(sent).toEqual([]);
    expect(document.activeElement).toBe(rows()[2].getByRole('button', {name: /^Use/}));

    // Confirming switches to the selected save
    fireEvent.click(rows()[2].getByRole('button', {name: /^Use/}));
    fireEvent.click(rows()[2].getByRole('button', {name: /^Confirm using/}));
    await waitFor(() => expect(rows()[2].getByText('Current')).toBeTruthy());
    expect(sent).toEqual([['POST', '/games/7/saves/1/use', undefined]]);
    await waitFor(() => expect(screen.queryByText('1 on hold')).toBeNull());
  });

  it('says when a save was made', () => {
    const now = new Date(2026, 11, 25, 9, 0, 0).getTime();
    expect(relativeWhen(new Date(2026, 11, 25, 8, 59, 30).toISOString(), now)).toBe('Just now');
    expect(relativeWhen(new Date(2026, 11, 25, 6, 0, 0).toISOString(), now)).toBe('3 hours ago');
    expect(relativeWhen(new Date(2026, 11, 24, 22, 0, 0).toISOString(), now)).toBe('Yesterday');
    // #17: 34 hours ago across two local calendar days must NOT say "Yesterday"
    expect(relativeWhen(new Date(2026, 11, 23, 23, 0, 0).toISOString(), now)).toBe('2 days ago');
    expect(relativeWhen(new Date(2026, 11, 20, 9, 0, 0).toISOString(), now)).toBe('5 days ago');
    // #17: Prior-year save 60-299 days old keeps its year, and inlineRelative keeps month capitalized
    const marchNow = new Date(2026, 2, 15, 12, 0, 0).getTime();
    const priorDec = relativeWhen(new Date(2025, 11, 20, 12, 0, 0).toISOString(), marchNow);
    expect(priorDec).toMatch(/2025/);
    expect(inlineRelative(new Date(2025, 11, 20, 12, 0, 0).toISOString(), marchNow)).toBe(priorDec);
    // #17: Future timestamp (>60s clock skew) is not masked as "Just now"
    expect(relativeWhen(new Date(2026, 11, 27, 12, 0, 0).toISOString(), now)).not.toBe('Just now');
    expect(relativeWhen('not-a-date', now)).toBe('');

    expect(saveDate(new Date(2026, 11, 25, 8, 0, 0).toISOString(), now)).toMatch(/^Today, 8:00/);
    expect(saveDate(new Date(2026, 11, 24, 22, 0, 0).toISOString(), now)).toMatch(/^Yesterday, /);
    expect(saveDate(new Date(2025, 11, 20, 12, 0, 0).toISOString(), now)).toMatch(/2025/);
    expect(saveDate('not-a-date', now)).toBe('');
  });

  it('offers a search only once the list is long', async () => {
    const more = ['HeartGold', 'Two', 'Three', 'Four', 'Five', 'Six'].map((name, index) => ({...vault.games[0], id: 8 + index, name, platform: 'Nintendo DS', held: 0}));
    vault = {...vault, games: [vault.games[0], ...more.slice(0, 5)]};
    const {unmount} = open();
    await screen.findByRole('heading', {name: 'HeartGold'});
    expect(screen.queryByRole('searchbox')).toBeNull();
    unmount();

    vault = {...vault, games: [vault.games[0], ...more]};
    open();
    const search = await screen.findByRole('searchbox', {name: 'Filter saved games'});
    fireEvent.change(search, {target: {value: 'heart nintendo'}});
    expect(screen.queryByRole('heading', {name: 'Radical Red'})).toBeNull();
    expect(screen.getByRole('heading', {name: 'HeartGold'})).toBeTruthy();
    fireEvent.change(search, {target: {value: 'missing'}});
    expect(screen.getByText('No games match.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Show all games'}));
    expect(screen.getByRole('heading', {name: 'Radical Red'})).toBeTruthy();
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
    fireEvent.click(screen.getByRole('button', {name: 'Connect a phone or tablet'}));
    const addDeviceBtn = screen.getByRole('button', {name: 'Add device'});
    expect(addDeviceBtn.getAttribute('data-agent-confirm')).toBeTruthy();
    fireEvent.click(addDeviceBtn);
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

  it('suggests continuing from the likely earlier version right after adding a new game', async () => {
    vault = {fridge: true, devices: [], games: [
      {id: 7, name: 'Patch Quest v4.1', platform: 'Game Boy Advance', cartridge_code: 'HB01', available: true, uploaded: true,
        saved_at: '2026-12-22T18:00:00+00:00', play_ms: 0, held: 0},
      {id: 8, name: 'Space Maze', platform: 'Game Boy Advance', cartridge_code: 'SP01', available: true, uploaded: true,
        saved_at: '2026-12-23T18:00:00+00:00', play_ms: 0, held: 0},
    ]};
    open();
    fireEvent.click(await screen.findByRole('button', {name: 'Add a game'}));
    fireEvent.change(await screen.findByLabelText(/^Game file/), {target: {files: [new File(['GBA'], 'Patch Quest v4.2.gba')]}});
    fireEvent.click(screen.getByRole('button', {name: 'Add game'}));
    expect(await screen.findByText('Continue Patch Quest v4.2 from Patch Quest v4.1?')).toBeTruthy();
    expect(screen.getByText(/A save from an older version usually works, but check the hack's notes/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Continue from this save'}));
    await waitFor(() => expect(sent.at(-1)).toEqual(['POST', '/games/20/saves/carry-over', '{"from_game_id":7,"current_save_id":0}']));
    expect(await screen.findByText('Copied the current save from Patch Quest v4.1. Your devices load it next.')).toBeTruthy();
  });

  it('offers carry-over on a game with no save and inside Show saves', async () => {
    vault = {fridge: true, devices: [], games: [
      {id: 7, name: 'Patch Quest v4.1', platform: 'Game Boy Advance', cartridge_code: 'HB01', available: true, uploaded: true,
        saved_at: '2026-12-22T18:00:00+00:00', play_ms: 0, held: 0},
      {id: 9, name: 'Patch Quest v4.2', platform: 'Game Boy Advance', cartridge_code: 'HB01', available: true, uploaded: true,
        saved_at: null, play_ms: 0, held: 0},
    ]};
    open();
    fireEvent.click(await screen.findByRole('button', {name: "Continue Patch Quest v4.2 from another game's save"}));
    fireEvent.click(screen.getByRole('button', {name: 'Continue from this save'}));
    await waitFor(() => expect(sent).toEqual([['POST', '/games/9/saves/carry-over', '{"from_game_id":7,"current_save_id":0}']]));

    fireEvent.click(screen.getByRole('button', {name: 'Show saves for Patch Quest v4.1'}));
    fireEvent.click(await screen.findByRole('button', {name: 'Upload, copy or remove'}));
    fireEvent.click(screen.getByRole('button', {name: "Continue Patch Quest v4.1 from another game's save"}));
    expect(screen.getByText(/Patch Quest v4.1's current save stays in its history/)).toBeTruthy();
  });

  it('says what went wrong and tries again', async () => {
    refuse = 'Arcade is restarting.';
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Arcade is restarting.');
    refuse = '';
    fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
    expect(await screen.findByRole('heading', {name: 'Radical Red'})).toBeTruthy();
  });

  it('starts over and clears a one-time device password when the account changes', async () => {
    const view = open();
    fireEvent.change(await screen.findByLabelText('Device name'), {target: {value: 'iPhone'}});
    fireEvent.click(screen.getByRole('button', {name: 'Connect a phone or tablet'}));
    fireEvent.click(screen.getByRole('button', {name: 'Add device'}));
    expect(await screen.findByText('cozysave_secret')).toBeTruthy();
    session = {user: {id: 'u-2'}, access_token: 'jwt'};
    vault = {fridge: true, devices: [], games: []};
    view.rerender(<MemoryRouter initialEntries={['/arcade/saves']}><ArcadeSaves /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByText('cozysave_secret')).toBeNull());
    expect(screen.queryByText('Radical Red')).toBeNull();
  });
});
