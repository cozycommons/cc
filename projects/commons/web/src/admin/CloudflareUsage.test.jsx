import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import CloudflareUsage from './CloudflareUsage.jsx';
import { adminRequest } from './api.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));

const sample = {
  configured: true,
  plan: 'free',
  status: 'red',
  fetched_at: '2026-12-27T06:30:00Z',
  window_start: '2026-12-27T00:00:00Z',
  metrics: [
    { key: 'do_requests', label: 'DO requests', used: 55_000, limit: 100_000, unit: 'count', period: 'today_utc', percent: 55, status: 'yellow' },
    { key: 'do_duration', label: 'DO duration', used: 10_000, limit: 13_000, unit: 'gb_s', period: 'today_utc', percent: 76.9, status: 'red' },
    { key: 'do_rows_read', label: 'SQLite rows read', used: 120_000, limit: 5_000_000, unit: 'count', period: 'today_utc', percent: 2.4, status: 'green' },
    { key: 'do_storage', label: 'SQLite storage', used: 25_000_000, limit: 5_000_000_000, unit: 'bytes', period: 'account_total', percent: 0.5, status: 'green' },
  ],
};

beforeEach(() => {
  adminRequest.mockReset();
});
afterEach(cleanup);

it('renders green, yellow, and red statuses with formatted free-tier usage', async () => {
  adminRequest.mockResolvedValueOnce(sample);
  render(<CloudflareUsage onAccessLost={vi.fn()} />);

  const section = screen.getByRole('region', { name: 'Cloudflare DO' });
  expect(await within(section).findByText('Near limit')).toHaveAttribute('data-status', 'red');

  const requestsRow = within(section).getByText('DO requests').closest('li');
  expect(requestsRow).toHaveAttribute('data-status', 'yellow');
  expect(within(requestsRow).getByText('55k / 100k · 55%')).toBeInTheDocument();
  expect(within(requestsRow).getByText('Watch')).toBeInTheDocument();

  const durationRow = within(section).getByText('DO duration').closest('li');
  expect(durationRow).toHaveAttribute('data-status', 'red');
  expect(within(durationRow).getByText('10k GB-s / 13k GB-s · 77%')).toBeInTheDocument();
  expect(within(durationRow).getByText('High')).toBeInTheDocument();

  const storageRow = within(section).getByText('SQLite storage').closest('li');
  expect(storageRow).toHaveAttribute('data-status', 'green');
  expect(within(storageRow).getByText('25.0 MB / 5 GB · 0.5%')).toBeInTheDocument();
  expect(within(storageRow).getByText('OK')).toBeInTheDocument();
});

it('shows setup guidance when Cloudflare credentials are not configured', async () => {
  adminRequest.mockResolvedValueOnce({ configured: false, plan: 'free', status: 'unconfigured', metrics: [] });
  render(<CloudflareUsage onAccessLost={vi.fn()} />);
  expect(await screen.findByText(/CLOUDFLARE_ACCOUNT_ID/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('refreshes with bypass cache and reports auth loss', async () => {
  const onAccessLost = vi.fn();
  adminRequest
    .mockResolvedValueOnce(sample)
    .mockResolvedValueOnce({ ...sample, status: 'green', metrics: [{ ...sample.metrics[0], used: 200, percent: 0.2, status: 'green' }] })
    .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));

  render(<CloudflareUsage onAccessLost={onAccessLost} />);
  expect(await screen.findByText('Near limit')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('Healthy')).toBeInTheDocument();
  expect(adminRequest).toHaveBeenCalledWith('/cloudflare-usage?refresh=true', expect.anything());

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledWith(403));
});
