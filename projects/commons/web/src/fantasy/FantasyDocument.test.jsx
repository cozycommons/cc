import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Link } from 'react-router-dom';
import FantasyDocument from './FantasyDocument.jsx';

vi.mock('./Fantasy.jsx', () => ({ default: () => <><p>Fantasy page</p><Link to="/fantasy/1-2">Matchup</Link><Link to="/dice">Dice</Link></> }));
vi.mock('../analytics/RouteAnalytics.jsx', () => ({ default: () => null }));

afterEach(() => { window.history.replaceState({}, '', '/'); });

it('stays in the document inside Fantasy and reloads once when a link leaves it', async () => {
  window.history.replaceState({}, '', '/fantasy');
  const reload = vi.fn();
  render(<FantasyDocument reload={reload} />);
  fireEvent.click(screen.getByRole('link', { name: 'Matchup' }));
  expect(window.location.pathname).toBe('/fantasy/1-2');
  expect(screen.getByText('Fantasy page')).toBeInTheDocument();
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: 'Dice' }));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(window.location.pathname).toBe('/dice');
  expect(screen.queryByText('Fantasy page')).toBeNull();
});

it('reloads when browser history returns to another project', async () => {
  window.history.replaceState({}, '', '/fantasy');
  const reload = vi.fn();
  render(<FantasyDocument reload={reload} />);
  await act(async () => {
    window.history.replaceState({}, '', '/trips');
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  });
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
});

// nginx decodes the path and merges slashes before it picks this document, so it also arrives at
// addresses the router does not match. Reloading one of those would fetch this document again, forever.
it.each([
  ['/fantasy%2F1-2', '/fantasy/1-2'],
  ['/fantasy%2f1-2?tab=days#top', '/fantasy/1-2?tab=days#top'],
  ['//fantasy', '/fantasy'],
  ['//fantasy//1-2', '/fantasy/1-2'],
  ['/x%2F..%2Ffantasy', '/fantasy'],
  ['/fantasy%2F%FF', '/fantasy'],
])('opens %s at %s without reloading', async (address, canonical) => {
  window.history.replaceState({}, '', window.location.origin + address);
  const reload = vi.fn();
  render(<React.StrictMode><FantasyDocument reload={reload} /></React.StrictMode>);
  expect(await screen.findByText('Fantasy page')).toBeInTheDocument();
  expect(window.location.href).toBe(window.location.origin + canonical);
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: 'Dice' }));
  await waitFor(() => expect(reload).toHaveBeenCalled());
  expect(window.location.pathname).toBe('/dice');
});
