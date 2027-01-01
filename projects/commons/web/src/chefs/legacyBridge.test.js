import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startLegacyBridge } from './legacyBridge.js';
import LegacyChefsSignIn, { chefsDestination } from './LegacyChefsSignIn.jsx';

const chefs = 'https://chefs.cozycommons.dev';
const parent = { postMessage: vi.fn() };
const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
vi.mock('../supabase.js', () => ({ auth: {}, getClient: () => ({ auth: { getSession } }) }));

let receive;
beforeEach(() => {
  vi.stubGlobal('parent', parent);
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => { if (type === 'message') receive = listener; });
  getSession.mockResolvedValue({ data: { session: { user: { id: 'member-a' }, access_token: 'synthetic' } } });
  parent.postMessage.mockClear();
  startLegacyBridge();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

const send = (operation, params = {}, origin = chefs, source = parent) => receive({ origin, source, data: { id: 7, type: 'chefs-request', operation, ...params } });

it('copies only Chefs and Sous Vide storage to the exact parent origin', async () => {
  localStorage.setItem('sousvide.steak', '{"mm":32}');
  localStorage.setItem('not-chefs', 'not shared');
  await send('storage', {}, 'https://other.cozycommons.dev');
  await send('storage', {}, chefs, { postMessage: vi.fn() });
  expect(parent.postMessage).toHaveBeenCalledTimes(1);
  await send('storage');
  expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'chefs-response', value: expect.objectContaining({ 'sousvide.steak': '{"mm":32}' }) }), chefs);
  expect(parent.postMessage.mock.lastCall[0].value).not.toHaveProperty('not-chefs');
});

it('does not transfer private roast data after the Commons account changes', async () => {
  localStorage.setItem('chefs.roast.cooks', '[{"id":"cook-a"}]');
  localStorage.setItem('chefs.roast', '{"ovenF":275}');
  await send('storage', { userId: 'member-a' });
  expect(parent.postMessage.mock.lastCall[0].value['chefs.roast.cooks']).toBe('[{"id":"cook-a"}]');
  await send('storage', { userId: 'member-b' });
  expect(parent.postMessage.mock.lastCall[0].value).not.toHaveProperty(['chefs.roast.cooks']);
  expect(parent.postMessage.mock.lastCall[0].value['chefs.roast']).toBe('{"ovenF":275}');
});

it('refuses a saved-cook operation if Commons switched accounts', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await send('forget', { equipment: 'oven:still', userId: 'member-b' });
  expect(fetch).not.toHaveBeenCalled();
  expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringMatching(/account changed/) }), chefs);
});

it('preserves a permitted sign-in return including query and hash, rejects external URLs', () => {
  expect(chefsDestination('/chefs/sousvide?foo=1#plan')).toBe(`${chefs}/chefs/sousvide?foo=1#plan`);
  expect(chefsDestination('//other.cozycommons.dev/chefs')).toBe(chefs);
  expect(chefsDestination('/chefs/cooks')).toBe(chefs);
});

it('forwards an old sign-in link to Cozy Chefs without starting a Commons sign-in', () => {
  const replace = vi.fn();
  vi.stubGlobal('location', { search: '?path=%2Fchefs%2Froast%3Fa%3D1', replace });
  getSession.mockClear();
  render(React.createElement(LegacyChefsSignIn));
  expect(replace.mock.calls).toEqual([[`${chefs}/chefs/roast?a=1`]]);
  expect(screen.getByRole('link').getAttribute('href')).toBe(`${chefs}/chefs/roast?a=1`);
  expect(getSession).not.toHaveBeenCalled();
});
