import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import FridgeShelf from './FridgeShelf.jsx';
import { NO_CONTENT_ORIGIN } from './fridgeContent.js';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const HOSTILE = '<b onclick=alert(1)>Quake</b>';
const items = [
  { library_id: 'G1', label: HOSTILE, kind: 'game', entry: 'play/index.html', member_count: 3, bytes: 10 },
  { library_id: 'M1', label: 'Holiday video', kind: 'media', entry: '', member_count: 1, bytes: 10 },
];

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function shelf(base) {
  const request = vi.fn(async (path) => (path === '/fridge/library' ? { items } : { base_url: base, expires_at: '2099-01-01T00:00:00Z' }));
  render(<FridgeShelf request={request} />);
  return request;
}

it('lists only the owner’s fridge games and launches the entry in a new tab', async () => {
  const tab = { opener: 'page', close: vi.fn(), location: { href: '' } };
  vi.spyOn(window, 'open').mockReturnValue(tab);
  const request = shelf('https://content.example.test/fridge/c/tk/');
  fireEvent.click(await screen.findByRole('button', { name: HOSTILE }));
  expect(screen.queryByText('Holiday video')).toBeNull();
  await waitFor(() => expect(tab.location.href).toBe('https://content.example.test/fridge/c/tk/play/index.html'));
  expect(tab.opener).toBeNull();
  expect(request).toHaveBeenCalledWith('/fridge/library/G1/ticket', 'POST', {});
});

it('explains a missing content origin instead of opening the API origin', async () => {
  const tab = { opener: 'page', close: vi.fn(), location: { href: '' } };
  vi.spyOn(window, 'open').mockReturnValue(tab);
  shelf('https://api.example.test/fridge/c/tk/');
  fireEvent.click(await screen.findByRole('button', { name: HOSTILE }));
  expect(await screen.findByText(NO_CONTENT_ORIGIN)).toBeInTheDocument();
  expect(tab.close).toHaveBeenCalled();
});

it('renders nothing when the library is unavailable', async () => {
  const request = vi.fn(async () => { throw new Error('Arcade could not complete the request.'); });
  const { container } = render(<FridgeShelf request={request} />);
  await waitFor(() => expect(request).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
});
