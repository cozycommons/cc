// @vitest-environment node
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {RETRY_WAITS_MS, fetchThroughRestart} from './fetchThroughRestart';

beforeEach(() => {vi.useFakeTimers(); vi.stubGlobal('fetch', vi.fn());});
afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals();});

it('reads again when the API is restarting', async () => {
  const answer = {ok: true};
  fetch.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(answer);
  const loading = fetchThroughRestart('/arcade/package', {method: 'GET'});
  await vi.runAllTimersAsync();
  expect(await loading).toBe(answer);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('reports the lost connection once every wait is used', async () => {
  fetch.mockImplementation(async () => {throw new TypeError('Failed to fetch');});
  const loading = expect(fetchThroughRestart('/arcade/package')).rejects.toThrow('Failed to fetch');
  await vi.runAllTimersAsync();
  await loading;
  expect(fetch).toHaveBeenCalledTimes(RETRY_WAITS_MS.length + 1);
});

it.each(['POST', 'PUT', 'DELETE'])('never sends a %s twice', async method => {
  fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(fetchThroughRestart('/arcade/sessions', {method})).rejects.toThrow('Failed to fetch');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('returns a refusal without asking again', async () => {
  const refusal = {ok: false, status: 403};
  fetch.mockResolvedValueOnce(refusal);
  expect(await fetchThroughRestart('/arcade/package')).toBe(refusal);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('stops at once when the request was cancelled', async () => {
  fetch.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
  await expect(fetchThroughRestart('/arcade/package')).rejects.toThrow('Aborted');
  expect(fetch).toHaveBeenCalledTimes(1);
});
