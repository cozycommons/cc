import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MouseSetting from './MouseSetting.jsx';
import { useMouse } from './codLobby.jsx';
import { ACCOUNT_PATH, MOUSE_GAMES, MOUSE_KEY, accountMouse, loadMouse, saveMouse, withAccountMouse, withMouse } from './mouse.js';

vi.mock('../api', () => ({ getUrl: () => 'https://api.example.test' }));

const URL_IN = 'https://play.example.test/arcade/w/wl.tok/?play=1&map=mp_dome#profile=wp.tok';
const SESSION = { user: { id: 'u-1' } };
const before = [...MOUSE_GAMES];
let doc;
let request;

beforeEach(() => {
  localStorage.clear();
  MOUSE_GAMES.clear();
  MOUSE_GAMES.add('mw2');
  doc = { rev: 0, files: {} };
  request = vi.fn(async (path, method = 'GET', body) => {
    expect(path).toBe(ACCOUNT_PATH);
    if (method === 'GET') return doc;
    if (body.base_rev !== doc.rev) throw Object.assign(new Error('conflict'), { status: 409 });
    doc = { rev: doc.rev + 1, files: body.files };
    return doc;
  });
});
afterEach(() => {
  MOUSE_GAMES.clear();
  before.forEach((game) => MOUSE_GAMES.add(game));
});

function Lobby({ game = 'mw2' }) {
  const mouse = useMouse(request, SESSION, game);
  return mouse ? <MouseSetting {...mouse} /> : null;
}
const sensitivity = () => screen.getByLabelText('Counter-Strike sensitivity');
const type = (input, value) => {
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value } });
};
const loaded = () => act(async () => {});

it('passes a saved sensitivity to a game that reads it and keeps the rest of the address', () => {
  expect(withMouse(URL_IN, 'mw2')).toBe(URL_IN);
  saveMouse({ sensitivity: 0.4, dpi: 1600 });
  const url = new URL(withMouse(URL_IN, 'mw2'));
  expect(Object.fromEntries(url.searchParams)).toEqual({ play: '1', map: 'mp_dome', cs_sens: '0.4' });
  expect(url.hash).toBe('#profile=wp.tok');
});

it('leaves a game that cannot read it alone', () => {
  saveMouse({ sensitivity: 0.4, dpi: null });
  expect(withMouse(URL_IN, 'halo-ce')).toBe(URL_IN);
  const { container } = render(<Lobby game="halo-ce" />);
  expect(container).toBeEmptyDOMElement();
  expect(request).not.toHaveBeenCalled();
});

it('saves what the player types to the account and shows the length of a full turn', async () => {
  render(<Lobby />);
  await loaded();
  type(sensitivity(), '0,4');
  expect(withMouse(URL_IN, 'mw2')).toContain('cs_sens=0.4');
  fireEvent.blur(sensitivity());
  type(screen.getByLabelText('Mouse DPI (optional)'), '1600');
  fireEvent.blur(screen.getByLabelText('Mouse DPI (optional)'));
  await waitFor(() => expect(accountMouse(doc.files)).toEqual({ sensitivity: 0.4, dpi: 1600 }));
  expect(screen.getByText(/A full turn takes 64\.9 cm/)).toBeInTheDocument();
});

it('brings the account setting to a browser that has none', async () => {
  doc = { rev: 3, files: withAccountMouse({}, { sensitivity: 0.4, dpi: null }) };
  const { result } = renderHook(() => useMouse(request, SESSION, 'mw2'));
  await waitFor(() => expect(result.current.mouse.sensitivity).toBe(0.4));
  expect(withMouse(URL_IN, 'mw2')).toContain('cs_sens=0.4');
});

it('says when the account could not be reached and still uses the value here', async () => {
  request.mockRejectedValue(new Error('offline'));
  render(<Lobby />);
  await loaded();
  type(sensitivity(), '0.4');
  fireEvent.blur(sensitivity());
  expect(await screen.findByText(/saved in this browser only/)).toBeInTheDocument();
  expect(withMouse(URL_IN, 'mw2')).toContain('cs_sens=0.4');
});

it('keeps the last good value while the text is wrong, and forgets it when cleared', async () => {
  saveMouse({ sensitivity: 0.4, dpi: null });
  render(<Lobby />);
  await loaded();
  type(sensitivity(), '40');
  expect(screen.queryByText('Enter a sensitivity from 0.05 to 10.')).toBeNull();
  fireEvent.blur(sensitivity());
  expect(screen.getByText('Enter a sensitivity from 0.05 to 10.')).toBeInTheDocument();
  expect(loadMouse().sensitivity).toBe(0.4);
  type(sensitivity(), '');
  expect(withMouse(URL_IN, 'mw2')).toBe(URL_IN);
});

it.each(['nope', '{"sensitivity":"fast"}', '{"sensitivity":99}', 'null'])('ignores a damaged saved setting: %s', (saved) => {
  localStorage.setItem(MOUSE_KEY, saved);
  expect(withMouse(URL_IN, 'mw2')).toBe(URL_IN);
  expect(accountMouse({ 'save/mouse.json': btoa(saved) })?.sensitivity ?? null).toBeNull();
});
