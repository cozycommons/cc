import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PlaceSearch from './PlaceSearch.jsx';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const store = { label: 'The UPS Store', area: '142 W 31 St, Manhattan', lat: 40.74, lng: -73.99 };

function setup(places = []) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ places }) })));
  const onPick = vi.fn();
  const onImportLink = vi.fn();
  render(<PlaceSearch onPick={onPick} onImportLink={onImportLink} />);
  const input = screen.getByRole('searchbox');
  fireEvent.focus(input);
  return { input, onPick, onImportLink };
}

it('pastes an address, keeps focus, shows a pending state and picks the first business on Enter', async () => {
  vi.stubGlobal('navigator', { clipboard: { readText: async () => '  The UPS Store, 142 W 31st St  ' } });
  const { input, onPick } = setup([store]);
  fireEvent.click(screen.getByText('Paste a Maps link'));
  expect(await screen.findByText('Searching…')).toBeTruthy();
  expect(input.value).toBe('The UPS Store, 142 W 31st St');
  expect(document.activeElement).toBe(input);
  expect(await screen.findByText(store.area)).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ name: store.label, detail: store.area }));
});

it('shows the empty state only after settling and still offers paste', async () => {
  const { input } = setup();
  fireEvent.change(input, { target: { value: 'Nowhere' } });
  expect(input.value).toBe('Nowhere');
  expect(screen.queryByText(/No matches/)).toBeNull();
  expect(await screen.findByText(/No matches. Try a street address/)).toBeTruthy();
  expect(screen.getByText('Paste a Maps link')).toBeTruthy();
});

it('imports Maps shares and keeps unrelated URLs out of search', () => {
  const { input, onImportLink } = setup();
  const paste = (value) => fireEvent.paste(input, { clipboardData: { getData: () => value } });
  expect(paste('https://example.com')).toBe(true);
  fireEvent.change(input, { target: { value: 'https://example.com' } });
  expect(screen.getByText('Paste a Google Maps or Apple Maps link, or an address.')).toBeTruthy();
  paste('Visit https://maps.apple/p/abcdef');
  expect(onImportLink).toHaveBeenCalledWith('Visit https://maps.apple/p/abcdef');
  expect(fetch).not.toHaveBeenCalled();
});

it('leaves ordinary paste to the browser even while editing', () => {
  const { input } = setup();
  fireEvent.change(input, { target: { value: '350 ' } });
  expect(fireEvent.paste(input, { clipboardData: { getData: () => '5th Ave' } })).toBe(true);
  expect(input.value).toBe('350 ');
});

const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const response = (places) => ({ ok: true, json: async () => ({ places }) });

it('shows local results first, rounds bias, and preserves rows between GPS updates', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => response([store])));
  const view = (lat) => <PlaceSearch near={{ lat, lng: -73.9876 }} />;
  const { rerender } = render(view(40.7401));
  const input = screen.getByRole('searchbox');
  fireEvent.change(input, { target: { value: 'up' } });
  await advance(500);
  expect(fetch).toHaveBeenCalledTimes(1);
  const params = (n) => Object.fromEntries(new URL(fetch.mock.calls[n][0]).searchParams);
  expect(params(0)).toMatchObject({ lat: '40.74', lng: '-73.99', external: 'false' });
  fireEvent.change(input, { target: { value: 'ups' } });
  await advance(120);
  expect(screen.getByText(store.area)).toBeTruthy();
  expect(params(1).external).toBe('false');
  rerender(view(40.7403));
  fetch.mockResolvedValueOnce(response([{ ...store, area: 'New details' }]));
  await advance(230);
  expect(params(2).external).toBe('true');
  expect(screen.getByText('New details')).toBeTruthy();
  rerender(view(48.86));
  expect(screen.getByText('New details')).toBeTruthy();
  await advance(350);
  expect(params(3)).toEqual({ q: 'ups', limit: '8', external: 'false' });
  expect(params(4)).toEqual({ q: 'ups', limit: '8', external: 'true' });
});

it('keeps upgraded results when the local response arrives last', async () => {
  vi.useFakeTimers();
  const { input } = setup([store]);
  let finish;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  fireEvent.change(input, { target: { value: 'ups' } });
  await advance(350);
  await act(async () => { finish(response([])); });
  expect(screen.getByText(store.area)).toBeTruthy();
});

it.each(['pick', 'edit', 'blur'])('queues Enter only for the current input (%s)', async (action) => {
  vi.useFakeTimers();
  const { input, onPick } = setup([store]);
  fetch.mockResolvedValueOnce(response([]));
  fireEvent.change(input, { target: { value: 'ups' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await advance(120);
  expect(onPick).not.toHaveBeenCalled();
  if (action === 'edit') fireEvent.change(input, { target: { value: 'target' } });
  if (action === 'blur') fireEvent.blur(input);
  await advance(400);
  expect(onPick).toHaveBeenCalledTimes(action === 'pick' ? 1 : 0);
});

it.each([['10001', 0], ['10002', 120]])('waits for the verified branch on Enter for target %s', async (zip, delay) => {
  vi.useFakeTimers();
  const local = { ...store, label: 'Target', area: 'Manhattan' };
  const { input, onPick } = setup([{ ...local, area: zip }]);
  fetch.mockResolvedValueOnce(response([local]));
  fireEvent.change(input, { target: { value: `target ${zip}` } });
  await advance(delay);
  fireEvent.keyDown(input, { key: 'Enter' });
  await advance(349 - delay);
  expect(screen.getByText('Manhattan')).toBeTruthy();
  expect(onPick).not.toHaveBeenCalled();
  await advance(1);
  expect(onPick).toHaveBeenCalledTimes(1);
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ name: 'Target', detail: zip }));
});

it('does not auto-select an unverified local branch on Enter when external ZIP lookup fails', async () => {
  vi.useFakeTimers();
  const local = { ...store, label: 'Target', area: 'Manhattan' };
  const { input, onPick } = setup();
  fetch.mockResolvedValueOnce(response([local])).mockRejectedValueOnce(new Error('offline'));
  fireEvent.change(input, { target: { value: 'target 10001' } });
  await advance(120);
  fireEvent.keyDown(input, { key: 'Enter' });
  await advance(300);
  expect(onPick).not.toHaveBeenCalled();
});

it('distinguishes network failures from an empty search', async () => {
  vi.useFakeTimers();
  const { input } = setup();
  fetch.mockRejectedValue(new Error('offline'));
  fireEvent.change(input, { target: { value: 'ups' } });
  await advance(350);
  expect(screen.getByText('Search is unavailable. Try again.')).toBeTruthy();
  expect(screen.queryByText(/No matches/)).toBeNull();
});
