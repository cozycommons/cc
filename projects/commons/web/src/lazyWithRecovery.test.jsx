import React, { Suspense } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { lazyPartWithRecovery, lazyWithRecovery } from './lazyWithRecovery.js';
import {KidsOpening} from './KidsOpening.jsx';
import ChunkErrorBoundary from './ChunkErrorBoundary.jsx';
import { recoverChunkLoad, reloadFresh } from './chunkRecovery.js';
import { decodePhotoCode } from '@cozy/perf/photoCode.mjs';
import { readQr } from './perf/readQr.js';
import { sender } from './perf/perfClient.js';

vi.mock('./chunkRecovery.js', async original => ({ ...await original(), recoverChunkLoad: vi.fn(() => false), reloadFresh: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); recoverChunkLoad.mockClear(); });
it('handles lazy rejection and shows an error when the reload budget is exhausted', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = new Error('Failed to fetch dynamically imported module: /assets/old.js');
  const importer = vi.fn().mockRejectedValue(error);
  const emit = vi.spyOn(sender, 'emit');
  const Page = lazyWithRecovery(importer);
  render(<ChunkErrorBoundary><Suspense fallback={null}><Page /></Suspense></ChunkErrorBoundary>);
  expect(await screen.findByRole('alert')).toHaveTextContent('This page couldn’t load');
  expect(screen.getByRole('alert').querySelector('svg')).toHaveAttribute('viewBox', '0 0 33 33');
  fireEvent.click(screen.getByRole('button', { name: 'Reload page' }));
  expect(reloadFresh).toHaveBeenCalledOnce();
  const [code] = /CZ-\w{4}-\w{4}/.exec(screen.getByRole('alert').textContent);
  expect(readQr(screen.getByRole('alert').querySelector('svg'))).toMatch(new RegExp(`^${code} \\d\\d:\\d\\dZ [0-9a-f]{7}$`));
  expect(decodePhotoCode(code)).toMatchObject({ ok: true, stage: 'chunk', errorClass: 'chunk_load' });
  expect(screen.getByRole('alert')).toHaveTextContent(/ · \d\d:\d\d UTC · build [0-9a-f]{7}/);
  expect(screen.getByRole('alert')).toHaveTextContent('did not download. (chunk_load)');
  expect(importer).toHaveBeenCalledOnce();
  // The loading screen may wait for a later reload. The error screen, which someone may be reading, may not.
  expect(recoverChunkLoad.mock.calls).toEqual([[error, { fullPage: true }], [error, { fullPage: false }]]);
  // Sent synchronously by a page that knows no session (chunk failures must not depend on another import).
  expect(emit.mock.calls).toEqual([[expect.objectContaining({
    trace: expect.stringMatching(/^[0-9a-f]{16}$/), stage: 'chunk', status: 'error', error_class: 'chunk_load', photo_code: code, surface: 'commons',
  })]]);
});

it('names a crash as one, makes no request, and copies the code', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  const writeText = vi.fn().mockResolvedValue();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  document.head.insertAdjacentHTML('beforeend', '<meta name="cozy-build" content="5a7d1c7653f0">');
  const Broken = () => { throw new TypeError('x is not a function'); };
  try {
    render(<ChunkErrorBoundary><Broken /></ChunkErrorBoundary>);
    const alert = screen.getByRole('alert');
    expect(alert.querySelector('svg')).toHaveAttribute('viewBox', '0 0 33 33');
    expect(alert).toHaveTextContent('This page hit an error. (js_error)');
    fireEvent.click(screen.getByRole('button', { name: 'Copy photo code' }));
    expect(await screen.findByText('Copied')).toBeInTheDocument();
    expect(writeText.mock.calls[0][0]).toMatch(/^CZ-\w{4}-\w{4} · \d\d:\d\d UTC · build 5a7d1c7$/);
    expect(alert).toHaveTextContent(writeText.mock.calls[0][0]);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    document.head.querySelector('meta[name="cozy-build"]').remove();
    delete navigator.clipboard;
    vi.unstubAllGlobals();
  }
});
it('keeps the loading screen up while a reload is on its way, and gives up if the page never goes', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  recoverChunkLoad.mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const Page = lazyWithRecovery(() => Promise.reject(new Error('Unable to preload CSS for /assets/old.css')));
    render(<ChunkErrorBoundary><Suspense fallback={<p>Loading Cozy Kids…</p>}><Page /></Suspense></ChunkErrorBoundary>);
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(screen.getByText('Loading Cozy Kids…')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(await screen.findByRole('alert')).toHaveTextContent('chunk_load');
  } finally {
    vi.useRealTimers();
    recoverChunkLoad.mockReturnValue(false);
  }
});

it.each([
  [new Error('Failed to fetch dynamically imported module: /assets/old.js'), 2],
  [new Error('Unable to preload CSS for /assets/old.css'), 1],
])('asks once more for a page whose reload was called off, unless it would come without its styles: %s', async (error, asked) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  recoverChunkLoad.mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const importer = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ default: () => <p>The menu</p> });
    const Part = lazyPartWithRecovery(importer);
    render(<ChunkErrorBoundary><Suspense fallback={<p>Loading projects…</p>}><Part /></Suspense></ChunkErrorBoundary>);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(await screen.findByText(asked === 2 ? 'The menu' : /couldn’t load/)).toBeVisible();
    expect(importer).toHaveBeenCalledTimes(asked);
    expect(recoverChunkLoad.mock.calls[0]).toEqual([error, { fullPage: false }]);
  } finally {
    vi.useRealTimers();
    recoverChunkLoad.mockReturnValue(false);
  }
});

it('uses the Kids retry screen with a scannable report and records a tap on the same trace', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const emit = vi.spyOn(sender, 'emit');
  const Broken = () => { throw new TypeError('failed'); };
  render(<ChunkErrorBoundary renderIncident={incident => <KidsOpening incident={incident} />}><Broken /></ChunkErrorBoundary>);
  const alert = screen.getByRole('alert');
  expect(alert.textContent).not.toMatch(/CZ-|UTC|build|js_error/);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
  const [event] = emit.mock.calls[0];
  expect(readQr(screen.getByRole('button', {name: 'Copy game report'}).querySelector('svg'))).toContain(event.photo_code);
  fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({status: 'retry', trace: event.trace}));
  expect(screen.getByRole('progressbar')).toBeVisible();
});

it('attaches scrubbed error_detail, stack, device, and route breadcrumb on render crashes', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const emit = vi.spyOn(sender, 'emit');
  window.history.replaceState(null, '', '/dice/match?token=secret123');
  const Broken = () => { throw new TypeError('Cannot read foo with Bearer eyJhbGciOiJIUzI1NiJ9.abc.def'); };
  try {
    render(<ChunkErrorBoundary><Broken /></ChunkErrorBoundary>);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
    const [event] = emit.mock.calls[0];
    expect(event.error_class).toBe('js_error');
    expect(event.error_detail).toBe('TypeError: Cannot read foo with Bearer <secret>');
    expect(event.stack).toContain('Broken');
    expect(event.device).toMatch(/^\d+x\d+ dpr=/);
    expect(event.breadcrumbs).toEqual(['+0.0s route:/dice/match']);
    expect(JSON.stringify(event)).not.toMatch(/secret123|eyJhbGci/);
  } finally {
    window.history.replaceState(null, '', '/');
  }
});
