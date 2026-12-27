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
